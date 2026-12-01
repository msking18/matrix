/**
 * @fileoverview IPC handler factory for `WorkspaceRuntimePool` management,
 * live workspace/approval activity queries, and opt-in per-chat Git worktrees.
 */
import { resolve, sep } from 'node:path';
import type { ChatWorktreeInfo, PoolWorktreeIpcChannelMap } from '../../ipc/pool-worktree-contracts.ts';
import type { ToolApprovalBroker } from '../turns/tool-approval-broker.ts';
import type { ChatWorktreeService } from '../workspace/chat-worktree-service.ts';
import type { WorkspaceRuntime } from '../workspace/workspace-runtime.ts';
import type { WorkspaceRuntimePool } from '../workspace/workspace-runtime-pool.ts';

/** Dependencies injected into {@link createPoolWorktreeHandlers}. */
export interface PoolWorktreeHandlerDeps {
  pool: WorkspaceRuntimePool;
  approvalBroker: ToolApprovalBroker;
  worktreeService: ChatWorktreeService;
  resolveRuntime: (workspaceId?: string) => WorkspaceRuntime;
  syncOpenedWorkspace?: (rt: WorkspaceRuntime) => Promise<void>;
}

type PoolWorktreeTypedHandlers = {
  [K in keyof PoolWorktreeIpcChannelMap]: (req: PoolWorktreeIpcChannelMap[K]['req']) => Promise<PoolWorktreeIpcChannelMap[K]['res']>;
};

function updateNodeWorktreeCols(rt: WorkspaceRuntime, nodeId: string, worktreePath: string | null, branch: string | null): void {
  if (!rt.hasWorkspace || !nodeId || !rt.dagRepo.getNode(nodeId)) return;
  rt.db.raw
    .prepare('UPDATE conversation_nodes SET isolated_workspace_path = ?, vcs_branch_or_change_id = ? WHERE id = ?')
    .run(worktreePath, branch, nodeId);
}

/** Builds typed IPC handlers for `workspace:*` pool channels, `approvals:*`, and `worktree:*`. */
export function createPoolWorktreeHandlers(deps: PoolWorktreeHandlerDeps): PoolWorktreeTypedHandlers {
  const { pool, approvalBroker, worktreeService, resolveRuntime, syncOpenedWorkspace } = deps;
  const worktrees = new Map<string, ChatWorktreeInfo>();

  const wtKey = (workspaceDir: string, nodeId: string): string => `${resolve(workspaceDir)}::${nodeId}`;

  const resolveWorktreeInfo = (
    rt: WorkspaceRuntime,
    req: { nodeId?: string; worktreePath?: string; branch?: string; baseRevisionId?: string },
  ): ChatWorktreeInfo => {
    const nodeId = req.nodeId?.trim() || '';
    if (nodeId) {
      const cached = worktrees.get(wtKey(rt.workspaceDir, nodeId));
      if (cached) return cached;
      const node = rt.dagRepo.getNode(nodeId);
      if (node?.isolatedWorkspacePath) {
        return {
          nodeId,
          rootWorkspaceDir: rt.workspaceDir,
          worktreePath: node.isolatedWorkspacePath,
          branch: req.branch ?? node.vcsBranchOrChangeId ?? `chat-${nodeId}`,
          baseRevisionId: req.baseRevisionId,
          migratedDirtyFiles: [],
        };
      }
    }
    const explicitPath = req.worktreePath?.trim();
    if (explicitPath) {
      const resolvedPath = resolve(explicitPath);
      for (const info of worktrees.values()) {
        if (resolve(info.worktreePath) === resolvedPath) return info;
      }
      return {
        nodeId: nodeId || 'chat',
        rootWorkspaceDir: rt.workspaceDir,
        worktreePath: resolvedPath,
        branch: req.branch ?? (nodeId ? `chat-${nodeId}` : ''),
        baseRevisionId: req.baseRevisionId,
        migratedDirtyFiles: [],
      };
    }
    throw new Error(`No active worktree found for node "${nodeId || 'unknown'}".`);
  };

  return {
    'workspace:openPooled': async (req) => {
      const dirOrId = req?.workspaceDir?.trim();
      if (!dirOrId) throw new Error('workspaceDir is required for workspace:openPooled.');
      const { workspaceId, runtime } = pool.open(dirOrId);
      if (syncOpenedWorkspace) await syncOpenedWorkspace(runtime);
      if (req.clientId?.trim()) pool.attachClient(req.clientId.trim(), workspaceId);
      const context = await runtime.workspaceService.getContext();
      const workspaces = pool.listOpen();
      const summary = workspaces.find((w) => w.workspaceId === workspaceId);
      return {
        workspaceId,
        workspaceDir: runtime.workspaceDir,
        workspaceName: summary?.workspaceName ?? runtime.workspaceDir,
        context: context as unknown as Record<string, unknown>,
        workspaces,
      };
    },
    'workspace:closePooled': async (req) => {
      const wsId = req?.workspaceId?.trim();
      if (!wsId) throw new Error('workspaceId is required for workspace:closePooled.');
      const summary = pool.listOpen().find((w) => w.workspaceId === wsId);
      const activeRuns = summary ? summary.activeTurns + summary.activeSubagents + summary.activeBgTasks : 0;
      if (activeRuns > 0 && !req?.force) {
        return { closed: false, activeRuns, requiresConfirm: true, workspaces: pool.listOpen() };
      }
      const closed = pool.closeWorkspace(wsId);
      return { closed, activeRuns, workspaces: pool.listOpen() };
    },
    'workspace:listOpen': async () => ({ workspaces: pool.listOpen() }),
    'workspace:getActivity': async (req) => {
      const wsId = req?.workspaceId?.trim() || undefined;
      const all = pool.listOpen();
      return {
        workspaces: wsId ? all.filter((w) => w.workspaceId === wsId) : all,
        pendingApprovals: approvalBroker.listPending(wsId),
      };
    },
    'approvals:listPending': async (req) => ({
      approvals: approvalBroker.listPending(req?.workspaceId?.trim() || undefined),
    }),
    'worktree:create': async (req) => {
      const rt = resolveRuntime(req?.workspaceId);
      if (!rt.hasWorkspace) throw new Error('No active project workspace is open');
      const info = await worktreeService.createForNode({
        workspaceDir: rt.workspaceDir,
        nodeId: req.nodeId,
        migrateDirtyFiles: req.migrateDirtyFiles,
      });
      worktrees.set(wtKey(rt.workspaceDir, req.nodeId), info);
      updateNodeWorktreeCols(rt, req.nodeId, info.worktreePath, info.branch);
      return info;
    },
    'worktree:diff': async (req) => {
      const rt = resolveRuntime(req?.workspaceId);
      if (!rt.hasWorkspace) throw new Error('No active project workspace is open');
      const info = resolveWorktreeInfo(rt, req ?? {});
      const diff = await worktreeService.getDiffPreview(rt.workspaceDir, info.worktreePath);
      return { ...diff, worktreePath: info.worktreePath };
    },
    'worktree:merge': async (req) => {
      const rt = resolveRuntime(req?.workspaceId);
      if (!rt.hasWorkspace) throw new Error('No active project workspace is open');
      return worktreeService.mergeIntoRoot(resolveWorktreeInfo(rt, req ?? {}));
    },
    'worktree:remove': async (req) => {
      const rt = resolveRuntime(req?.workspaceId);
      if (!rt.hasWorkspace) throw new Error('No active project workspace is open');
      const info = resolveWorktreeInfo(rt, req ?? {});
      const targetPrefix = resolve(info.worktreePath);
      const stopScopedProcesses = (): void => {
        for (const task of rt.backgroundTaskManager.list({ status: 'running' })) {
          const taskCwd = resolve(task.cwd);
          if (taskCwd === targetPrefix || taskCwd.startsWith(`${targetPrefix}${sep}`)) {
            rt.backgroundTaskManager.kill(task.id);
          }
        }
      };
      const res = await worktreeService.removeWorktree({
        workspaceDir: rt.workspaceDir,
        worktreePath: info.worktreePath,
        branch: info.branch || req?.branch,
        stopScopedProcesses,
      });
      worktrees.delete(wtKey(rt.workspaceDir, info.nodeId));
      updateNodeWorktreeCols(rt, info.nodeId, null, null);
      return res;
    },
  };
}
