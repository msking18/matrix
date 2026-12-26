/**
 * @fileoverview Tool-execution wiring helpers for `FileLeaseGuard` pre-edit claims
 * and post-shell modified-path collision checks in shared-tree mode.
 */
import type { WorkspaceFolderConfig } from '../../workspace/workspace-settings-store.ts';
import type { FileLeaseClaim } from './file-lease-guard.ts';
import { captureWorkspaceFileIndex, type FileStatEntry } from '../runtime/shell-provenance.helper.ts';
import type { ToolExecContext } from '../tools/agent-tools-executor.ts';

/** Claims shared-tree file leases for structured file mutation tools before acquiring disk locks. */
export async function claimToolFileLeases(ctx: ToolExecContext, wsDir: string, paths: string[]): Promise<void> {
  if (ctx.mode !== 'project' || !ctx.fileLeaseGuard || ctx.isSharedTree === false) return;
  const workspaceId = ctx.workspaceId ?? ctx.projectId ?? 'default';
  const runId = ctx.runId ?? ctx.turnId ?? 'run-tool';
  const nodeId = ctx.nodeId ?? 'node';
  for (const filePath of paths) {
    const res = await ctx.fileLeaseGuard.claimForEdit({
      workspaceId,
      workspaceDir: wsDir,
      filePath,
      runId,
      nodeId,
      signal: ctx.signal,
      emitStatus: ctx.emitStatus ?? ctx.onBrowserEvent,
    });
    if (!res.allowed) {
      const holderDesc = res.holder ? `held by node ${res.holder.nodeId} (${res.holder.runId})` : 'held by another active run';
      if (res.action === 'fork_worktree') {
        throw new Error(`File lease conflict on "${filePath}" (${holderDesc}): user chose to fork a worktree before editing.`);
      }
      throw new Error(`File lease conflict on "${filePath}" (${holderDesc}): edit denied.`);
    }
  }
}

/** Diffs workspace file stats before/after `run_shell` and flags collisions with active leases. */
export function detectShellLeaseCollisions(
  ctx: ToolExecContext,
  wsDir: string,
  beforeIndex: Map<string, FileStatEntry> | null,
  folders?: WorkspaceFolderConfig,
): FileLeaseClaim[] {
  if (!beforeIndex || ctx.mode !== 'project' || !ctx.fileLeaseGuard || ctx.isSharedTree === false) return [];
  const afterIndex = captureWorkspaceFileIndex(wsDir, folders);
  const modifiedPaths: string[] = [];
  for (const [rel, prev] of beforeIndex) {
    const next = afterIndex.get(rel);
    if (!next || prev.size !== next.size || prev.mtimeMs !== next.mtimeMs) modifiedPaths.push(rel);
  }
  for (const rel of afterIndex.keys()) {
    if (!beforeIndex.has(rel)) modifiedPaths.push(rel);
  }
  if (modifiedPaths.length === 0) return [];
  return ctx.fileLeaseGuard.checkShellDiffCollisions({
    workspaceId: ctx.workspaceId ?? ctx.projectId ?? 'default',
    workspaceDir: wsDir,
    modifiedPaths,
    runId: ctx.runId ?? ctx.turnId ?? 'run-shell',
    nodeId: ctx.nodeId ?? 'node',
  });
}
