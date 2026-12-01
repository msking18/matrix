/**
 * @fileoverview Mercurial (`hg`), Subversion (`svn`), and Universal Directory-Fallback
 * VCS isolation and provenance adapters plus adapter auto-detection (F-09, F-10, ADR D3).
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { ProvenanceCommitManifest } from '../../../shared-types/src/index.ts';
import type { IsolatedWorkspaceHandle, MergeResult, VCSAdapter, VcsCommandRunner } from '../vcs-types.ts';
import {
  appendProvenanceJsonl,
  applySnapshotHandle,
  createSnapshotHandle,
  pathExists,
  readProvenanceJsonl,
  sanitizeTaskName,
} from './adapter-fs.helper.ts';
import { execVcsRunner, GitProvenanceAdapter, JujutsuProvenanceAdapter } from './git-jj.adapter.ts';

/**
 * Mercurial (`hg`) VCS adapter using `hg share` workspace isolation,
 * `hg pull`/`hg merge` reconciliation, and `.matrix/provenance.jsonl` persistence.
 */
export class MercurialProvenanceAdapter implements VCSAdapter {
  /** Canonical VCS identifier. */
  readonly kind = 'hg' as const;
  private readonly runner: VcsCommandRunner;

  /** Creates a Mercurial provenance adapter with an optional injectable command runner. */
  constructor(runner: VcsCommandRunner = execVcsRunner) {
    this.runner = runner;
  }

  /** Returns true when `workspacePath` contains `.hg` or responds to `hg root`. */
  async detect(workspacePath: string): Promise<boolean> {
    if (await pathExists(path.join(workspacePath, '.hg'))) return true;
    return (await this.runner('hg', ['root'], workspacePath)).exitCode === 0;
  }

  /** Provisions an isolated Mercurial shared working copy under `.matrix/hg-shares/<task>`. */
  async createIsolatedWorkspace(workspacePath: string, branchOrTaskName: string): Promise<IsolatedWorkspaceHandle> {
    const safeTask = sanitizeTaskName(branchOrTaskName);
    const isolatedPath = path.join(workspacePath, '.matrix', 'hg-shares', safeTask);
    await fs.mkdir(path.dirname(isolatedPath), { recursive: true });
    const res = await this.runner('hg', ['share', workspacePath, isolatedPath], workspacePath);
    if (res.exitCode !== 0) {
      throw new Error(`Failed to create Mercurial share ${safeTask}: ${res.stderr || res.stdout}`);
    }
    return { kind: 'hg', rootWorkspacePath: workspacePath, isolatedPath, branchOrTaskId: safeTask };
  }

  /** Pulls and merges changes from the isolated Mercurial working copy into `rootWorkspacePath`. */
  async mergeOrApplyWorkspace(handle: IsolatedWorkspaceHandle): Promise<MergeResult> {
    const pullRes = await this.runner('hg', ['pull', handle.isolatedPath], handle.rootWorkspacePath);
    if (pullRes.exitCode !== 0) {
      return {
        merged: false,
        conflictFiles: [],
        summary: pullRes.stderr.trim() || pullRes.stdout.trim() || 'Mercurial pull failed',
      };
    }
    const mergeRes = await this.runner('hg', ['merge', '--noninteractive', '--tool', 'internal:merge'], handle.rootWorkspacePath);
    if (mergeRes.exitCode === 0) {
      return { merged: true, conflictFiles: [], summary: mergeRes.stdout.trim() || `Merged Mercurial workspace ${handle.branchOrTaskId}` };
    }
    const resolveRes = await this.runner('hg', ['resolve', '--list'], handle.rootWorkspacePath);
    const conflictFiles = resolveRes.stdout.split(/\r?\n/).filter((l) => l.startsWith('U ')).map((l) => l.slice(2).trim()).filter(Boolean);
    return { merged: false, conflictFiles, summary: mergeRes.stderr.trim() || mergeRes.stdout.trim() || 'Mercurial merge failed' };
  }

  /** Persists a revision provenance manifest to `.matrix/provenance.jsonl`. */
  async persistCommitProvenance(workspacePath: string, revisionId: string, manifest: ProvenanceCommitManifest): Promise<void> {
    await appendProvenanceJsonl(path.join(workspacePath, '.matrix', 'provenance.jsonl'), revisionId, manifest);
  }

  /** Reads a revision provenance manifest from `.matrix/provenance.jsonl`. */
  async readCommitProvenance(workspacePath: string, revisionId: string): Promise<ProvenanceCommitManifest | null> {
    return readProvenanceJsonl(path.join(workspacePath, '.matrix', 'provenance.jsonl'), revisionId);
  }
}

/**
 * Subversion (`svn`) VCS adapter delegating workspace isolation to filesystem snapshots
 * and persisting provenance via `svn propset --revprop` mirrored to `.matrix/provenance.jsonl`.
 */
export class SvnProvenanceAdapter implements VCSAdapter {
  /** Canonical VCS identifier. */
  readonly kind = 'svn' as const;
  private readonly runner: VcsCommandRunner;

  /** Creates an SVN provenance adapter with an optional injectable command runner. */
  constructor(runner: VcsCommandRunner = execVcsRunner) {
    this.runner = runner;
  }

  /** Returns true when `workspacePath` contains `.svn` or responds to `svn info`. */
  async detect(workspacePath: string): Promise<boolean> {
    if (await pathExists(path.join(workspacePath, '.svn'))) return true;
    return (await this.runner('svn', ['info'], workspacePath)).exitCode === 0;
  }

  /** Provisions a filesystem snapshot workspace for SVN parallel edits. */
  async createIsolatedWorkspace(workspacePath: string, branchOrTaskName: string): Promise<IsolatedWorkspaceHandle> {
    return createSnapshotHandle('svn', workspacePath, branchOrTaskName);
  }

  /** Syncs modified files from the isolated snapshot back into `rootWorkspacePath`. */
  async mergeOrApplyWorkspace(handle: IsolatedWorkspaceHandle): Promise<MergeResult> {
    return applySnapshotHandle(handle);
  }

  /** Writes provenance to `.matrix/provenance.jsonl` and `svn propset matrix:provenance --revprop`. */
  async persistCommitProvenance(workspacePath: string, revisionId: string, manifest: ProvenanceCommitManifest): Promise<void> {
    const payload: ProvenanceCommitManifest = { ...manifest, revisionId };
    await appendProvenanceJsonl(path.join(workspacePath, '.matrix', 'provenance.jsonl'), revisionId, payload);
    await this.runner(
      'svn',
      ['propset', 'matrix:provenance', '--revprop', '-r', revisionId, JSON.stringify(payload), workspacePath],
      workspacePath,
    );
  }

  /** Reads provenance from `svn propget matrix:provenance --revprop`, falling back to `.matrix/provenance.jsonl`. */
  async readCommitProvenance(workspacePath: string, revisionId: string): Promise<ProvenanceCommitManifest | null> {
    const res = await this.runner('svn', ['propget', 'matrix:provenance', '--revprop', '-r', revisionId, workspacePath], workspacePath);
    if (res.exitCode === 0 && res.stdout.trim()) {
      try {
        const parsed = JSON.parse(res.stdout) as unknown;
        if (parsed && typeof parsed === 'object' && 'revisionId' in parsed) {
          return parsed as ProvenanceCommitManifest;
        }
      } catch {
        // Fall through to JSONL mirror if revprop output is non-JSON.
      }
    }
    return readProvenanceJsonl(path.join(workspacePath, '.matrix', 'provenance.jsonl'), revisionId);
  }
}

/**
 * Universal sidecar adapter for workspaces without a recognized VCS, providing
 * copy-on-write snapshot isolation and `.matrix/provenance.jsonl` persistence.
 */
export class UniversalSidecarAdapter implements VCSAdapter {
  /** Canonical VCS identifier. */
  readonly kind = 'directory-fallback' as const;

  /** Returns true whenever `workspacePath` exists on disk. */
  async detect(workspacePath: string): Promise<boolean> {
    return pathExists(workspacePath);
  }

  /** Copies workspace files into `.matrix/snapshots/<task>`, skipping VCS and dependency dirs. */
  async createIsolatedWorkspace(workspacePath: string, branchOrTaskName: string): Promise<IsolatedWorkspaceHandle> {
    return createSnapshotHandle('directory-fallback', workspacePath, branchOrTaskName);
  }

  /** Copies modified or new files from the snapshot directory back into `rootWorkspacePath`. */
  async mergeOrApplyWorkspace(handle: IsolatedWorkspaceHandle): Promise<MergeResult> {
    return applySnapshotHandle(handle);
  }

  /** Appends a revision provenance manifest to `.matrix/provenance.jsonl`. */
  async persistCommitProvenance(workspacePath: string, revisionId: string, manifest: ProvenanceCommitManifest): Promise<void> {
    await appendProvenanceJsonl(path.join(workspacePath, '.matrix', 'provenance.jsonl'), revisionId, manifest);
  }

  /** Looks up a revision provenance manifest from `.matrix/provenance.jsonl`. */
  async readCommitProvenance(workspacePath: string, revisionId: string): Promise<ProvenanceCommitManifest | null> {
    return readProvenanceJsonl(path.join(workspacePath, '.matrix', 'provenance.jsonl'), revisionId);
  }
}

/**
 * Detects the active VCS adapter for `workspacePath` in priority order:
 * `jj` -> `git` -> `hg` -> `svn` -> `UniversalSidecarAdapter`.
 */
export async function detectVcsAdapter(workspacePath: string, runner?: VcsCommandRunner): Promise<VCSAdapter> {
  const candidates: VCSAdapter[] = [
    new JujutsuProvenanceAdapter(runner),
    new GitProvenanceAdapter(runner),
    new MercurialProvenanceAdapter(runner),
    new SvnProvenanceAdapter(runner),
  ];
  for (const adapter of candidates) {
    if (await adapter.detect(workspacePath)) return adapter;
  }
  return new UniversalSidecarAdapter();
}
