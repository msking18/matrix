/**
 * @fileoverview IPC handler factory for `agentTasks:*` channels across Project
 * (`WorkspaceTasksRepository`) and Quick Chat (`QuickChatTasksStore`) modes.
 */
import type { SetTaskItemInput } from '../../../../../packages/storage/src/repositories/workspace-tasks-graph.helper.ts';
import type { AgentTasksIpcChannelMap } from '../../ipc/agent-tasks-contracts.ts';
import { isQuickChatMode } from '../../ipc/harness-contracts.ts';
import type { QuickChatTaskPatchInput } from '../registry/quick-chat-tasks-store.ts';
import {
  assertChecklistOnly, filterTaskStatus, notifyTaskUpdated, pickPatch, requireConvId,
  resolveProjectScope, toProjectTaskView, toQuickChatItem, toQuickChatTaskView,
  type AgentTasksIpcHandlerDeps,
} from './agent-tasks-ipc.helper.ts';

export type { AgentTasksIpcHandlerDeps };

type AgentTaskChannels = keyof AgentTasksIpcChannelMap;
type TypedAgentTaskHandlers = {
  [K in AgentTaskChannels]: (req: AgentTasksIpcChannelMap[K]['req']) => Promise<AgentTasksIpcChannelMap[K]['res']>;
};

/** Builds typed IPC handlers for all 7 `agentTasks:*` channels in Project and Quick Chat modes. */
export function createAgentTaskIpcHandlers(deps: AgentTasksIpcHandlerDeps): TypedAgentTaskHandlers {
  const qcTasks = () => deps.globalRegistry.quickChats.tasks;

  return {
    'agentTasks:list': async (req) => {
      if (isQuickChatMode(req.mode)) {
        const list = qcTasks().list(requireConvId(req.conversationId)).map(toQuickChatTaskView);
        return { tasks: filterTaskStatus(list, req.status) };
      }
      if (req.scope === 'node' && !req.nodeId?.trim()) throw new Error('agentTasks:list with scope "node" requires nodeId.');
      const { rt } = resolveProjectScope(deps, req.workspaceId);
      const filter = req.scope === 'workspace' || req.nodeId === undefined
        ? { projectId: rt.projectId, ...(req.status ? { status: req.status } : {}) }
        : { projectId: rt.projectId, nodeId: req.nodeId, ...(req.status ? { status: req.status } : {}) };
      return { tasks: rt.tasksRepo.listTasks(filter).map(toProjectTaskView) };
    },

    'agentTasks:set': async (req) => {
      for (const t of req.tasks) {
        if (!String(t.title ?? '').trim()) throw new Error('Task title cannot be empty.');
      }
      if (isQuickChatMode(req.mode)) {
        const convId = requireConvId(req.conversationId);
        const tasks = qcTasks().setTasks(convId, req.tasks.map(toQuickChatItem)).map(toQuickChatTaskView);
        notifyTaskUpdated(deps, { mode: 'quick_chat', scopeKey: `quick_chat:${convId}`, conversationId: convId, action: 'set', tasks, editSummary: `Replaced task list (${tasks.length} items)` });
        return { tasks };
      }
      const { rt, wsId } = resolveProjectScope(deps, req.workspaceId);
      const nodeId = req.nodeId ?? null;
      const tasks = rt.tasksRepo.setTasks({ projectId: rt.projectId, nodeId, tasks: req.tasks }).map(toProjectTaskView);
      notifyTaskUpdated(deps, { mode: 'project', scopeKey: `project:${wsId}:${nodeId ?? 'workspace'}`, workspaceId: wsId, projectId: rt.projectId, nodeId, action: 'set', tasks, editSummary: `Replaced task list (${tasks.length} items)` });
      return { tasks };
    },

    'agentTasks:create': async (req) => {
      const raw = req.task ?? (req as unknown as SetTaskItemInput);
      const title = String(raw.title ?? '').trim();
      if (!title) throw new Error('Task title must be non-empty.');
      if (isQuickChatMode(req.mode)) {
        const convId = requireConvId(req.conversationId);
        const task = toQuickChatTaskView(qcTasks().create(convId, toQuickChatItem({ ...raw, title })));
        const tasks = qcTasks().list(convId).map(toQuickChatTaskView);
        notifyTaskUpdated(deps, { mode: 'quick_chat', scopeKey: `quick_chat:${convId}`, conversationId: convId, action: 'create', task, tasks, editSummary: `Added task "${task.title}"` });
        return { task, tasks };
      }
      const { rt, wsId } = resolveProjectScope(deps, req.workspaceId);
      const nodeId = req.nodeId ?? null;
      const task = toProjectTaskView(rt.tasksRepo.createTask({ ...raw, title, projectId: rt.projectId, nodeId }));
      const tasks = rt.tasksRepo.listTasks({ projectId: rt.projectId, nodeId }).map(toProjectTaskView);
      notifyTaskUpdated(deps, { mode: 'project', scopeKey: `project:${wsId}:${nodeId ?? 'workspace'}`, workspaceId: wsId, projectId: rt.projectId, nodeId, action: 'create', task, tasks, editSummary: `Added task "${task.title}"` });
      return { task, tasks };
    },

    'agentTasks:update': async (req) => {
      if ((req.title !== undefined && !req.title.trim()) || (req.patch?.title !== undefined && !req.patch.title.trim())) {
        throw new Error('Task title cannot be empty.');
      }
      const patch = { ...pickPatch(req), ...(req.patch ? pickPatch(req.patch) : {}) };
      if (isQuickChatMode(req.mode)) {
        assertChecklistOnly(patch as unknown as Record<string, unknown>, 'update');
        const cur = qcTasks().get(req.taskId);
        if (!cur) throw new Error(`Unknown quick chat task "${req.taskId}".`);
        if (req.conversationId && cur.conversationId !== req.conversationId.trim()) throw new Error('Task does not belong to this conversation.');
        const task = toQuickChatTaskView(qcTasks().update(req.taskId, patch as QuickChatTaskPatchInput));
        const tasks = qcTasks().list(cur.conversationId).map(toQuickChatTaskView);
        notifyTaskUpdated(deps, { mode: 'quick_chat', scopeKey: `quick_chat:${cur.conversationId}`, conversationId: cur.conversationId, action: 'update', task, tasks, editSummary: `Updated task "${task.title}" (${task.status})` });
        return { task, tasks };
      }
      const { rt, wsId } = resolveProjectScope(deps, req.workspaceId);
      const cur = rt.tasksRepo.getTaskById(req.taskId);
      if (!cur || cur.projectId !== rt.projectId) throw new Error(`Unknown workspace task "${req.taskId}".`);
      if (req.nodeId !== undefined && cur.nodeId !== req.nodeId) throw new Error('Cannot update a task belonging to another conversation node.');
      const task = toProjectTaskView(rt.tasksRepo.updateTask(req.taskId, patch));
      const tasks = rt.tasksRepo.listTasks({ projectId: rt.projectId, nodeId: cur.nodeId }).map(toProjectTaskView);
      notifyTaskUpdated(deps, { mode: 'project', scopeKey: `project:${wsId}:${cur.nodeId ?? 'workspace'}`, workspaceId: wsId, projectId: rt.projectId, nodeId: cur.nodeId, action: 'update', task, tasks, editSummary: `Updated task "${task.title}" (${task.status})` });
      return { task, tasks };
    },

    'agentTasks:reorder': async (req) => {
      if (isQuickChatMode(req.mode)) {
        const convId = requireConvId(req.conversationId);
        const tasks = qcTasks().reorder(convId, req.orderedIds).map(toQuickChatTaskView);
        notifyTaskUpdated(deps, { mode: 'quick_chat', scopeKey: `quick_chat:${convId}`, conversationId: convId, action: 'reorder', tasks, editSummary: `Reordered ${tasks.length} tasks` });
        return { tasks };
      }
      const { rt, wsId } = resolveProjectScope(deps, req.workspaceId);
      const nodeId = req.nodeId ?? null;
      const tasks = rt.tasksRepo.reorderTasks(rt.projectId, nodeId, req.orderedIds).map(toProjectTaskView);
      notifyTaskUpdated(deps, { mode: 'project', scopeKey: `project:${wsId}:${nodeId ?? 'workspace'}`, workspaceId: wsId, projectId: rt.projectId, nodeId, action: 'reorder', tasks, editSummary: `Reordered ${tasks.length} tasks` });
      return { tasks };
    },

    'agentTasks:delete': async (req) => {
      if (isQuickChatMode(req.mode)) {
        const cur = qcTasks().get(req.taskId);
        const convId = req.conversationId?.trim() || cur?.conversationId;
        if (!cur || !convId) return { deleted: false, taskId: req.taskId, tasks: convId ? qcTasks().list(convId).map(toQuickChatTaskView) : [] };
        if (cur.conversationId !== convId) throw new Error('Task does not belong to this conversation.');
        const deleted = qcTasks().delete(req.taskId), tasks = qcTasks().list(convId).map(toQuickChatTaskView);
        if (deleted) notifyTaskUpdated(deps, { mode: 'quick_chat', scopeKey: `quick_chat:${convId}`, conversationId: convId, action: 'delete', deletedTaskId: req.taskId, tasks, editSummary: `Deleted task "${cur.title}"` });
        return { deleted, taskId: req.taskId, tasks };
      }
      const { rt, wsId } = resolveProjectScope(deps, req.workspaceId);
      const cur = rt.tasksRepo.getTaskById(req.taskId);
      if (cur && (cur.projectId !== rt.projectId || (req.nodeId !== undefined && cur.nodeId !== req.nodeId))) {
        throw new Error('Cannot delete a task belonging to another project or conversation node.');
      }
      if (!cur) return { deleted: false, taskId: req.taskId, tasks: [] };
      const deleted = rt.tasksRepo.deleteTask(req.taskId);
      const tasks = rt.tasksRepo.listTasks({ projectId: rt.projectId, nodeId: cur.nodeId }).map(toProjectTaskView);
      if (deleted) notifyTaskUpdated(deps, { mode: 'project', scopeKey: `project:${wsId}:${cur.nodeId ?? 'workspace'}`, workspaceId: wsId, projectId: rt.projectId, nodeId: cur.nodeId, action: 'delete', deletedTaskId: req.taskId, tasks, editSummary: `Deleted task "${cur.title}"` });
      return { deleted, taskId: req.taskId, tasks };
    },

    'agentTasks:cloneForBranch': async (req) => {
      const sourceNodeId = req.sourceNodeId?.trim();
      const targetNodeId = req.targetNodeId?.trim();
      if (!sourceNodeId || !targetNodeId) throw new Error('sourceNodeId and targetNodeId must be non-empty.');
      if (sourceNodeId === targetNodeId) throw new Error('sourceNodeId and targetNodeId must be different.');
      const { rt, wsId } = resolveProjectScope(deps, req.workspaceId);
      const tasks = rt.tasksRepo.cloneIncompleteTasksForBranch({
        projectId: rt.projectId, sourceNodeId, targetNodeId, sourceKind: req.sourceKind,
      }).map(toProjectTaskView);
      notifyTaskUpdated(deps, { mode: 'project', scopeKey: `project:${wsId}:${targetNodeId}`, workspaceId: wsId, projectId: rt.projectId, nodeId: targetNodeId, action: 'clone', tasks });
      return { tasks };
    },
  };
}
