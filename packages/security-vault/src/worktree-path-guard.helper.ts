/**
 * @fileoverview Worktree-aware protected path guard allowing normal repo access
 * inside `.matrix/worktrees/<id>` while blocking `.matrix` internals and credentials.
 */
import path from 'node:path';
import { isProtectedPathOrCommand } from './domain-guard.ts';

const MANAGED_WORKTREE_RE = /[/\\]\.matrix[/\\]worktrees[/\\][^/\\]+$/i;

/** Returns true when `workspaceRoot` is a Matrix-managed `.matrix/worktrees/<id>` directory. */
export function isManagedWorktreeRoot(workspaceRoot: string): boolean {
  return MANAGED_WORKTREE_RE.test(path.resolve(workspaceRoot));
}

/**
 * Checks whether `targetAbs` inside `workspaceRootAbs` hits a protected rule.
 * When `workspaceRootAbs` is a managed worktree, checks the relative subpath so the
 * worktree's own `.matrix/worktrees/<id>` prefix does not false-positive.
 */
export function isProtectedWorkspacePath(
  targetAbs: string,
  workspaceRootAbs: string,
): { blocked: boolean; reason?: string } {
  const root = path.resolve(workspaceRootAbs);
  const abs = path.resolve(targetAbs);
  if (isManagedWorktreeRoot(root)) {
    const rel = path.relative(root, abs);
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
      return isProtectedPathOrCommand(rel || '.');
    }
  }
  return isProtectedPathOrCommand(abs);
}
