/**
 * @fileoverview Opt-in per-chat Git worktree service with dirty-diff migration,
 * parent `.ag-memory-mcp` workspace binding, diff preview, merge-back, and
 * Windows `EBUSY`-safe pre-removal process cleanup.
 */

import { execFile } from 'node:child_process';
import { existsSync, promises as fs, rmSync } from 'node:fs';
import path from 'node:path';
import { execVcsRunner, GitProvenanceAdapter } from '../../../../../packages/vcs-provenance/src/adapters/git-jj.adapter.ts';
import type { VcsCommandResult, VcsCommandRunner } from '../../../../../packages/vcs-provenance/src/vcs-types.ts';

/** Metadata describing an active per-chat Git worktree provisioned for a DAG node. */
export interface ChatWorktreeInfo {
  nodeId: string;
  rootWorkspaceDir: string;
  worktreePath: string;
  branch: string;
  baseRevisionId?: string;
  migratedDirtyFiles: string[];
}

function applyPatchStdin(cwd: string, patchText: string): Promise<VcsCommandResult> {
  return new Promise((resolve) => {
    const opts = { cwd, maxBuffer: 10 * 1024 * 1024, windowsHide: true, timeout: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } };
    const child = execFile('git', ['apply', '--whitespace=nowarn', '-'], opts, (err, out, errOut) => {
      if (!err) return resolve({ exitCode: 0, stdout: String(out ?? ''), stderr: String(errOut ?? '') });
      resolve({ exitCode: typeof err.code === 'number' ? err.code : 1, stdout: String(out ?? ''), stderr: String(errOut ?? '') || err.message });
    });
    child.stdin?.end(patchText);
  });
}

function normalizeRelPath(rootDir: string, relPath: string): string | null {
  const cleaned = relPath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!cleaned) return null;
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, cleaned);
  if (resolvedTarget === resolvedRoot || !resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)) return null;
  return cleaned;
}

/** Manages opt-in per-chat Git worktrees, dirty migration, merge-back, and cleanup. */
export class ChatWorktreeService {
  private readonly runner: VcsCommandRunner;
  private readonly adapter: GitProvenanceAdapter;

  constructor(runner: VcsCommandRunner = execVcsRunner) {
    this.runner = runner;
    this.adapter = new GitProvenanceAdapter(runner);
  }

  /** Provisions `.matrix/worktrees/chat-<nodeId>` and migrates any listed dirty files. */
  async createForNode(params: { workspaceDir: string; nodeId: string; migrateDirtyFiles?: string[] }): Promise<ChatWorktreeInfo> {
    if (!(await this.adapter.detect(params.workspaceDir))) {
      throw new Error(`Workspace is not a Git repository: ${params.workspaceDir}`);
    }
    const handle = await this.adapter.createIsolatedWorkspace(params.workspaceDir, `chat-${params.nodeId}`);
    const migratedDirtyFiles = params.migrateDirtyFiles?.length
      ? await this.migrateDirtyFiles(params.workspaceDir, handle.isolatedPath, params.migrateDirtyFiles)
      : [];
    return {
      nodeId: params.nodeId,
      rootWorkspaceDir: params.workspaceDir,
      worktreePath: handle.isolatedPath,
      branch: handle.branchOrTaskId,
      baseRevisionId: handle.baseRevisionId,
      migratedDirtyFiles,
    };
  }

  /** Returns modified/untracked files and unified diff text in `worktreePath` vs root HEAD. */
  async getDiffPreview(workspaceDir: string, worktreePath: string): Promise<{ files: string[]; diffText: string }> {
    const headRes = await this.runner('git', ['rev-parse', 'HEAD'], workspaceDir);
    const baseRef = headRes.exitCode === 0 && headRes.stdout.trim() ? headRes.stdout.trim() : 'HEAD';
    const [namesRes, diffRes, untrackedRes] = await Promise.all([
      this.runner('git', ['diff', '--name-only', baseRef], worktreePath),
      this.runner('git', ['diff', baseRef], worktreePath),
      this.runner('git', ['ls-files', '--others', '--exclude-standard'], worktreePath),
    ]);
    const trackedFiles = namesRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const untrackedFiles = untrackedRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const files = Array.from(new Set([...trackedFiles, ...untrackedFiles]));
    const extraDiffs = await this.formatUntrackedDiffs(worktreePath, untrackedFiles);
    const diffText = [diffRes.stdout.trimEnd(), ...extraDiffs].filter(Boolean).join('\n');
    return { files, diffText };
  }

  /** Commits pending worktree edits if needed and merges the worktree branch into root. */
  async mergeIntoRoot(info: ChatWorktreeInfo): Promise<{ merged: boolean; conflictFiles: string[]; summary: string; revisionId?: string }> {
    const statusRes = await this.runner('git', ['status', '--porcelain'], info.worktreePath);
    if (statusRes.stdout.trim()) {
      const addRes = await this.runner('git', ['add', '-A'], info.worktreePath);
      if (addRes.exitCode !== 0) {
        return { merged: false, conflictFiles: [], summary: addRes.stderr || addRes.stdout || 'git add failed' };
      }
      const emailRes = await this.runner('git', ['config', 'user.email'], info.worktreePath);
      const commitArgs = emailRes.exitCode === 0 && emailRes.stdout.trim()
        ? ['commit', '-m', `matrix: worktree changes for ${info.nodeId}`]
        : ['-c', 'user.name=Matrix', '-c', 'user.email=matrix@local', 'commit', '-m', `matrix: worktree changes for ${info.nodeId}`];
      const commitRes = await this.runner('git', commitArgs, info.worktreePath);
      if (commitRes.exitCode !== 0) {
        return { merged: false, conflictFiles: [], summary: commitRes.stderr || commitRes.stdout || 'git commit failed' };
      }
    }
    return this.adapter.mergeOrApplyWorkspace({
      kind: 'git',
      rootWorkspacePath: info.rootWorkspaceDir,
      isolatedPath: info.worktreePath,
      branchOrTaskId: info.branch,
      baseRevisionId: info.baseRevisionId,
    });
  }

  /** Stops scoped child processes before removing the worktree and branch to avoid Windows EBUSY locks. */
  async removeWorktree(params: {
    workspaceDir: string; worktreePath: string; branch?: string; stopScopedProcesses?: () => Promise<void> | void;
  }): Promise<{ removed: boolean }> {
    if (params.stopScopedProcesses) await params.stopScopedProcesses();
    await this.runner('git', ['worktree', 'remove', '--force', params.worktreePath], params.workspaceDir);
    if (existsSync(params.worktreePath)) {
      rmSync(params.worktreePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      await this.runner('git', ['worktree', 'prune'], params.workspaceDir);
    }
    if (params.branch) await this.runner('git', ['branch', '-D', params.branch], params.workspaceDir);
    return { removed: !existsSync(params.worktreePath) };
  }

  /** Resolves fs execution dir (worktree when active) while pinning `.ag-memory-mcp` to parentWorkspaceDir. */
  resolveExecutionDirs(parentWorkspaceDir: string, worktreePath?: string | null): { fsWorkingDir: string; memoryWorkspaceDir: string } {
    const trimmed = worktreePath?.trim();
    return { fsWorkingDir: trimmed ? trimmed : parentWorkspaceDir, memoryWorkspaceDir: parentWorkspaceDir };
  }

  private async migrateDirtyFiles(rootDir: string, worktreePath: string, files: string[]): Promise<string[]> {
    const unique = Array.from(new Set(files.map((f) => normalizeRelPath(rootDir, f)).filter((f): f is string => Boolean(f))));
    if (unique.length === 0) return [];
    const tracked: string[] = [];
    const untracked: string[] = [];
    for (const rel of unique) {
      const lsRes = await this.runner('git', ['ls-files', '--error-unmatch', '--', rel], rootDir);
      if (lsRes.exitCode === 0) tracked.push(rel);
      else untracked.push(rel);
    }
    const migrated: string[] = [];
    if (tracked.length > 0) {
      const diffRes = await this.runner('git', ['diff', 'HEAD', '--', ...tracked], rootDir);
      if (diffRes.exitCode === 0 && diffRes.stdout.length > 0) {
        const applyRes = await applyPatchStdin(worktreePath, diffRes.stdout);
        if (applyRes.exitCode !== 0) {
          throw new Error(`Failed to apply migrated dirty diff: ${applyRes.stderr || applyRes.stdout}`);
        }
        const namesRes = await this.runner('git', ['diff', '--name-only', 'HEAD', '--', ...tracked], rootDir);
        migrated.push(...namesRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
      }
    }
    for (const rel of untracked) {
      const src = path.join(rootDir, rel);
      const dest = path.join(worktreePath, rel);
      if (!existsSync(src)) continue;
      const st = await fs.stat(src);
      if (!st.isFile()) continue;
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.copyFile(src, dest);
      migrated.push(rel);
    }
    return migrated;
  }

  private async formatUntrackedDiffs(worktreePath: string, files: string[]): Promise<string[]> {
    const chunks: string[] = [];
    for (const rel of files) {
      try {
        const raw = await fs.readFile(path.join(worktreePath, rel), 'utf8');
        const lines = raw.replace(/\r?\n$/, '').split(/\r?\n/);
        const body = raw.length === 0 ? '' : lines.map((l) => `+${l}`).join('\n');
        chunks.push(`diff --git a/${rel} b/${rel}\nnew file mode 100644\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${raw.length === 0 ? 0 : lines.length} @@\n${body}`);
      } catch {
        // Skip unreadable or non-regular untracked paths.
      }
    }
    return chunks;
  }
}
