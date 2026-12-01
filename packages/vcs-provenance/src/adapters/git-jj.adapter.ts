/**
 * @fileoverview Git worktree + Git Notes (`refs/notes/matrix`) and Jujutsu (`jj`)
 * workspace isolation and provenance adapters (F-09, F-10, ADR D3, ADR D12).
 */

import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { ProvenanceCommitManifest } from '../../../shared-types/src/index.ts';
import type { IsolatedWorkspaceHandle, MergeResult, VCSAdapter, VcsCommandResult, VcsCommandRunner } from '../vcs-types.ts';
import { appendProvenanceJsonl, pathExists, readProvenanceJsonl, sanitizeTaskName } from './adapter-fs.helper.ts';

/** Default VCS CLI runner wrapping `node:child_process.execFile` without shell interpolation. */
export const execVcsRunner: VcsCommandRunner = (command, args, cwd) =>
  new Promise<VcsCommandResult>((resolve) => {
    const opts = { cwd, maxBuffer: 10 * 1024 * 1024, windowsHide: true, timeout: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } };
    execFile(command, args, opts, (err, out, errOut) => {
      if (!err) {
        resolve({ exitCode: 0, stdout: String(out ?? ''), stderr: String(errOut ?? '') });
        return;
      }
      resolve({
        exitCode: typeof err.code === 'number' ? err.code : 1,
        stdout: String(out ?? ''),
        stderr: String(errOut ?? '') || err.message,
      });
    });
  });

/**
 * Git VCS adapter using `git worktree` for isolation, `.git/info/exclude`
 * for invisible Matrix state, and `refs/notes/matrix` for provenance manifests.
 */
export class GitProvenanceAdapter implements VCSAdapter {
  /** Canonical VCS identifier. */
  readonly kind = 'git' as const;
  private readonly runner: VcsCommandRunner;

  /** Creates a Git provenance adapter with an optional injectable command runner. */
  constructor(runner: VcsCommandRunner = execVcsRunner) {
    this.runner = runner;
  }

  /** Returns true when `workspacePath` is a Git repository or inside a worktree. */
  async detect(workspacePath: string): Promise<boolean> {
    if (await pathExists(path.join(workspacePath, '.git'))) {
      return true;
    }
    const res = await this.runner('git', ['rev-parse', '--is-inside-work-tree'], workspacePath);
    return res.exitCode === 0 && res.stdout.trim() === 'true';
  }

  /** Registers `.matrix/` in `.git/info/exclude` when `.git/info` exists (ADR D12). */
  async ensureGitExcludeRegistered(workspacePath: string): Promise<void> {
    const infoDir = path.join(workspacePath, '.git', 'info');
    if (!(await pathExists(infoDir))) {
      return;
    }
    const excludePath = path.join(infoDir, 'exclude');
    const existing = (await pathExists(excludePath)) ? await fs.readFile(excludePath, 'utf8') : '';
    const hasEntry = existing.split(/\r?\n/).some((line) => {
      const trimmed = line.trim();
      return trimmed === '.matrix/' || trimmed === '.matrix';
    });
    if (!hasEntry) {
      const prefix = existing.length === 0 || existing.endsWith('\n') ? '' : '\n';
      await fs.writeFile(excludePath, `${existing}${prefix}.matrix/\n`, 'utf8');
    }
  }

  /** Provisions an isolated Git worktree under `.matrix/worktrees/<task>` on `matrix/<task>`. */
  async createIsolatedWorkspace(workspacePath: string, branchOrTaskName: string): Promise<IsolatedWorkspaceHandle> {
    await this.ensureGitExcludeRegistered(workspacePath);
    const safeTask = sanitizeTaskName(branchOrTaskName);
    const isolatedPath = path.join(workspacePath, '.matrix', 'worktrees', safeTask);
    const branch = `matrix/${safeTask}`;
    await fs.mkdir(path.dirname(isolatedPath), { recursive: true });
    const headRes = await this.runner('git', ['rev-parse', 'HEAD'], workspacePath);
    const baseRevisionId = headRes.exitCode === 0 ? headRes.stdout.trim() : undefined;
    const addRes = await this.runner('git', ['worktree', 'add', isolatedPath, '-b', branch], workspacePath);
    if (addRes.exitCode !== 0) {
      throw new Error(`Failed to create Git worktree ${branch}: ${addRes.stderr || addRes.stdout}`);
    }
    return { kind: 'git', rootWorkspacePath: workspacePath, isolatedPath, branchOrTaskId: branch, baseRevisionId };
  }

  /** Merges the isolated branch back into `rootWorkspacePath` using `--no-ff`. */
  async mergeOrApplyWorkspace(handle: IsolatedWorkspaceHandle): Promise<MergeResult> {
    const mergeRes = await this.runner('git', ['merge', '--no-ff', '--no-edit', handle.branchOrTaskId], handle.rootWorkspacePath);
    if (mergeRes.exitCode === 0) {
      const headRes = await this.runner('git', ['rev-parse', 'HEAD'], handle.rootWorkspacePath);
      return {
        merged: true,
        conflictFiles: [],
        revisionId: headRes.exitCode === 0 ? headRes.stdout.trim() : undefined,
        summary: mergeRes.stdout.trim() || `Merged branch ${handle.branchOrTaskId}`,
      };
    }
    const diffRes = await this.runner('git', ['diff', '--name-only', '--diff-filter=U'], handle.rootWorkspacePath);
    const conflictFiles = diffRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    return {
      merged: false,
      conflictFiles,
      summary: mergeRes.stderr.trim() || mergeRes.stdout.trim() || 'Git merge failed with conflicts',
    };
  }

  /** Attaches a serialized provenance manifest to `revisionId` in `refs/notes/matrix`. */
  async persistCommitProvenance(workspacePath: string, revisionId: string, manifest: ProvenanceCommitManifest): Promise<void> {
    const payload = JSON.stringify({ ...manifest, revisionId });
    const res = await this.runner('git', ['notes', '--ref=matrix', 'add', '-f', '-m', payload, '--', revisionId], workspacePath);
    if (res.exitCode !== 0) {
      throw new Error(`Failed to persist Git note for ${revisionId}: ${res.stderr || res.stdout}`);
    }
  }

  /** Reads and parses the `refs/notes/matrix` manifest for `revisionId`, if present. */
  async readCommitProvenance(workspacePath: string, revisionId: string): Promise<ProvenanceCommitManifest | null> {
    const res = await this.runner('git', ['notes', '--ref=matrix', 'show', '--', revisionId], workspacePath);
    if (res.exitCode !== 0 || !res.stdout.trim()) return null;
    try {
      return JSON.parse(res.stdout) as ProvenanceCommitManifest;
    } catch {
      return null;
    }
  }
}

/**
 * Jujutsu (`jj`) VCS adapter using `jj workspace` isolation and immutable
 * change-ID keyed JSONL provenance storage under `.matrix/provenance/jj-changes.jsonl`.
 */
export class JujutsuProvenanceAdapter implements VCSAdapter {
  /** Canonical VCS identifier. */
  readonly kind = 'jj' as const;
  private readonly runner: VcsCommandRunner;

  /** Creates a Jujutsu provenance adapter with an optional injectable command runner. */
  constructor(runner: VcsCommandRunner = execVcsRunner) {
    this.runner = runner;
  }

  /** Returns true when `workspacePath` contains `.jj` or responds to `jj root`. */
  async detect(workspacePath: string): Promise<boolean> {
    if (await pathExists(path.join(workspacePath, '.jj'))) {
      return true;
    }
    const res = await this.runner('jj', ['root'], workspacePath);
    return res.exitCode === 0;
  }

  /** Provisions an isolated Jujutsu workspace under `.matrix/jj-workspaces/<task>`. */
  async createIsolatedWorkspace(workspacePath: string, branchOrTaskName: string): Promise<IsolatedWorkspaceHandle> {
    const safeTask = sanitizeTaskName(branchOrTaskName);
    const isolatedPath = path.join(workspacePath, '.matrix', 'jj-workspaces', safeTask);
    await fs.mkdir(path.dirname(isolatedPath), { recursive: true });
    const addRes = await this.runner('jj', ['workspace', 'add', isolatedPath, '--name', safeTask], workspacePath);
    if (addRes.exitCode !== 0) {
      throw new Error(`Failed to create Jujutsu workspace ${safeTask}: ${addRes.stderr || addRes.stdout}`);
    }
    return { kind: 'jj', rootWorkspacePath: workspacePath, isolatedPath, branchOrTaskId: safeTask };
  }

  /** Rebases the isolated Jujutsu workspace onto the root working copy and reports status. */
  async mergeOrApplyWorkspace(handle: IsolatedWorkspaceHandle): Promise<MergeResult> {
    const rebaseRes = await this.runner('jj', ['rebase', '-s', `${handle.branchOrTaskId}@`, '-d', '@'], handle.rootWorkspacePath);
    if (rebaseRes.exitCode === 0) {
      const statusRes = await this.runner('jj', ['status'], handle.rootWorkspacePath);
      return {
        merged: true,
        conflictFiles: [],
        summary: rebaseRes.stdout.trim() || statusRes.stdout.trim() || `Rebased jj workspace ${handle.branchOrTaskId}`,
      };
    }
    const conflictRes = await this.runner('jj', ['resolve', '--list'], handle.rootWorkspacePath);
    const conflictFiles = conflictRes.stdout.split(/\r?\n/).map((l) => l.trim().split(/\s+/)[0] ?? '').filter(Boolean);
    return {
      merged: false,
      conflictFiles,
      summary: rebaseRes.stderr.trim() || rebaseRes.stdout.trim() || 'Jujutsu rebase reported conflicts',
    };
  }

  /** Persists a change-ID keyed provenance manifest in `.matrix/provenance/jj-changes.jsonl`. */
  async persistCommitProvenance(workspacePath: string, revisionId: string, manifest: ProvenanceCommitManifest): Promise<void> {
    const jsonlPath = path.join(workspacePath, '.matrix', 'provenance', 'jj-changes.jsonl');
    await appendProvenanceJsonl(jsonlPath, revisionId, manifest);
  }

  /** Reads the latest provenance manifest for `revisionId` from `jj-changes.jsonl`. */
  async readCommitProvenance(workspacePath: string, revisionId: string): Promise<ProvenanceCommitManifest | null> {
    const jsonlPath = path.join(workspacePath, '.matrix', 'provenance', 'jj-changes.jsonl');
    return readProvenanceJsonl(jsonlPath, revisionId);
  }
}
