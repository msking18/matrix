/**
 * @fileoverview Typed IPC contracts for pooled multi-workspace runtime management,
 * live activity/pending-approval queries, and opt-in per-chat Git worktrees.
 */
import type { ChatWorktreeInfo } from '../server/workspace/chat-worktree-service.ts';
import type { PooledWorkspaceSummary } from '../server/workspace/workspace-runtime-pool.ts';
import type { PendingToolApproval } from '../server/turns/guards/tool-approval-broker.ts';

export type { ChatWorktreeInfo, PendingToolApproval, PooledWorkspaceSummary };

/** IPC channel definitions for runtime pool, activity, approvals, and chat worktrees. */
export interface PoolWorktreeIpcChannelMap {
  'workspace:openPooled': {
    req: { workspaceDir: string; clientId?: string; focus?: boolean };
    res: { workspaceId: string; workspaceDir: string; workspaceName: string; context?: Record<string, unknown>; workspaces: PooledWorkspaceSummary[] };
  };
  'workspace:closePooled': {
    req: { workspaceId: string; force?: boolean };
    res: { closed: boolean; activeRuns: number; requiresConfirm?: boolean; workspaces: PooledWorkspaceSummary[] };
  };
  'workspace:listOpen': {
    req: Record<string, never> | undefined;
    res: { workspaces: PooledWorkspaceSummary[] };
  };
  'workspace:getActivity': {
    req: { workspaceId?: string } | undefined;
    res: { workspaces: PooledWorkspaceSummary[]; pendingApprovals: PendingToolApproval[] };
  };
  'approvals:listPending': {
    req: { workspaceId?: string } | undefined;
    res: { approvals: PendingToolApproval[] };
  };
  'worktree:create': {
    req: { workspaceId?: string; nodeId: string; migrateDirtyFiles?: string[] };
    res: ChatWorktreeInfo;
  };
  'worktree:diff': {
    req: { workspaceId?: string; nodeId?: string; worktreePath?: string };
    res: { files: string[]; diffText: string; worktreePath: string };
  };
  'worktree:merge': {
    req: { workspaceId?: string; nodeId?: string; worktreePath?: string; branch?: string; baseRevisionId?: string };
    res: { merged: boolean; conflictFiles: string[]; summary: string; revisionId?: string };
  };
  'worktree:remove': {
    req: { workspaceId?: string; nodeId?: string; worktreePath?: string; branch?: string };
    res: { removed: boolean };
  };
}
