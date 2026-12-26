/**
 * @fileoverview Normalization, validation, scope resolution, and event-bus/tracker
 * sync helpers for `agentTasks:*` IPC handlers.
 */
import type {
  SetTaskItemInput,
  TaskPatchInput,
  WorkspaceTaskRecord,
} from '../../../../../packages/storage/src/repositories/workspace-tasks-graph.helper.ts';
import type { AgentTaskStatus, AgentTaskView } from '../../ipc/agent-tasks-contracts.ts';
import type { DaemonEventBus } from '../daemon/daemon-event-bus.ts';
import type { GlobalRegistryService } from '../registry/global-registry-service.ts';
import type { QuickChatTaskItemInput, QuickChatTaskRecord } from '../registry/quick-chat-tasks-store.ts';
import type { TaskMutationTracker } from '../turns/runtime/turn-tasks-sync.helper.ts';
import type { WorkspaceRuntime } from '../workspace/workspace-runtime.ts';

/** Dependencies shared by `agentTasks:*` IPC handler factories. */
export interface AgentTasksIpcHandlerDeps {
  getRuntime: (workspaceId?: string) => WorkspaceRuntime;
  globalRegistry: GlobalRegistryService;
  taskMutationTracker?: TaskMutationTracker;
  eventBus?: DaemonEventBus;
}

export function toProjectTaskView(t: WorkspaceTaskRecord): AgentTaskView {
  return {
    id: t.id, mode: 'project', projectId: t.projectId, nodeId: t.nodeId, conversationId: null,
    parentTaskId: t.parentTaskId, title: t.title, description: t.description, status: t.status,
    ownerKind: t.ownerKind, ownerId: t.ownerId, sortOrder: t.sortOrder, resultSummary: t.resultSummary,
    sourceKind: t.sourceKind, sourceId: t.sourceId, blockedBy: [...t.blockedBy], isReady: t.isReady,
    createdAt: t.createdAt, updatedAt: t.updatedAt, completedAt: t.completedAt,
  };
}

export function toQuickChatTaskView(t: QuickChatTaskRecord): AgentTaskView {
  return {
    id: t.id, mode: 'quick_chat', projectId: null, nodeId: null, conversationId: t.conversationId,
    parentTaskId: null, title: t.title, description: t.description, status: t.status,
    ownerKind: 'node', ownerId: t.conversationId, sortOrder: t.sortOrder, resultSummary: t.resultSummary,
    sourceKind: null, sourceId: null, blockedBy: [], isReady: t.status === 'pending',
    createdAt: t.createdAt, updatedAt: t.updatedAt, completedAt: t.completedAt,
  };
}

export function assertChecklistOnly(item: Record<string, unknown>, op: string): void {
  if (item.parentTaskId != null && item.parentTaskId !== '') throw new Error(`Quick Chat ${op} does not support parentTaskId.`);
  if (Array.isArray(item.blockedBy) && item.blockedBy.length > 0) throw new Error(`Quick Chat ${op} does not support blockedBy.`);
  if (item.ownerKind !== undefined && item.ownerKind !== 'node') throw new Error(`Quick Chat ${op} does not support ownerKind.`);
  if (item.ownerId != null && item.ownerId !== '') throw new Error(`Quick Chat ${op} does not support ownerId.`);
}

export function toQuickChatItem(item: SetTaskItemInput): QuickChatTaskItemInput {
  assertChecklistOnly(item as unknown as Record<string, unknown>, 'task');
  return { id: item.id, title: item.title, description: item.description, status: item.status, sortOrder: item.sortOrder, resultSummary: item.resultSummary };
}

export function pickPatch(src: TaskPatchInput): TaskPatchInput {
  const out: TaskPatchInput = {};
  if (src.parentTaskId !== undefined) out.parentTaskId = src.parentTaskId;
  if (src.title !== undefined) out.title = src.title;
  if (src.description !== undefined) out.description = src.description;
  if (src.status !== undefined) out.status = src.status;
  if (src.ownerKind !== undefined) out.ownerKind = src.ownerKind;
  if (src.ownerId !== undefined) out.ownerId = src.ownerId;
  if (src.sortOrder !== undefined) out.sortOrder = src.sortOrder;
  if (src.resultSummary !== undefined) out.resultSummary = src.resultSummary;
  if (src.blockedBy !== undefined) out.blockedBy = src.blockedBy;
  return out;
}

export function resolveProjectScope(deps: AgentTasksIpcHandlerDeps, workspaceId?: string) {
  const rt = deps.getRuntime(workspaceId);
  if (!rt.hasWorkspace) throw new Error('No active project workspace is open');
  const wsId = workspaceId?.trim() || deps.globalRegistry.resolveWorkspaceId(rt.workspaceDir) || rt.projectId;
  return { rt, wsId };
}

export function requireConvId(conversationId?: string): string {
  const id = conversationId?.trim();
  if (!id) throw new Error('conversationId is required in quick_chat mode.');
  return id;
}

export function filterTaskStatus(tasks: AgentTaskView[], status?: AgentTaskStatus | AgentTaskStatus[]): AgentTaskView[] {
  if (!status) return tasks;
  const allowed = new Set(Array.isArray(status) ? status : [status]);
  return tasks.filter((t) => allowed.has(t.status));
}

export function notifyTaskUpdated(
  deps: AgentTasksIpcHandlerDeps,
  p: {
    mode: 'project' | 'quick_chat'; scopeKey: string; workspaceId?: string; projectId?: string | null;
    nodeId?: string | null; conversationId?: string | null; action: string; tasks: AgentTaskView[];
    task?: AgentTaskView; deletedTaskId?: string; editSummary?: string;
  },
): void {
  if (p.editSummary) deps.taskMutationTracker?.recordUserEdit(p.scopeKey, p.editSummary);
  deps.eventBus?.publish({
    topic: 'task.updated',
    source: 'agent-tasks-ipc',
    ...(p.workspaceId ? { workspaceId: p.workspaceId } : {}),
    payload: {
      mode: p.mode, scopeKey: p.scopeKey, projectId: p.projectId ?? null, nodeId: p.nodeId ?? null,
      conversationId: p.conversationId ?? null, action: p.action, tasks: p.tasks,
      ...(p.task ? { task: p.task } : {}), ...(p.deletedTaskId ? { deletedTaskId: p.deletedTaskId } : {}),
    },
  });
}
