/**
 * @fileoverview IPC handler factory for `agentTasks:*` channels across Project
 * (`WorkspaceTasksRepository`) and Impromptu (`ImpromptuTasksStore`) modes.
 */
import type { SetTaskItemInput } from '../../../../../packages/storage/src/repositories/workspace-tasks-graph.helper.ts';
import type { AgentTasksIpcChannelMap } from '../../ipc/agent-tasks-contracts.ts';
import type { ImpromptuTaskPatchInput } from '../registry/impromptu-tasks-store.ts';
import {
  assertChecklistOnly, filterTaskStatus, notifyTaskUpdated, pickPatch, requireConvId,
  resolveProjectScope, toImpromptuItem, toImpromptuTaskView, toProjectTaskView,
  type AgentTasksIpcHandlerDeps,
} from './agent-tasks-ipc.helper.ts';

export type { AgentTasksIpcHandlerDeps };

type AgentTaskChannels = keyof AgentTasksIpcChannelMap;
type TypedAgentTaskHandlers = {
  [K in AgentTaskChannels]: (req: AgentTasksIpcChannelMap[K]['req']) => Promise<AgentTasksIpcChannelMap[K]['res']>;
};

/** Builds typed IPC handlers for all 7 `agentTasks:*` channels in Project and Impromptu modes. */
export function createAgentTaskIpcHandlers(deps: AgentTasksIpcHandlerDeps): TypedAgentTaskHandlers {
  const impTasks = () => deps.globalRegistry.impromptu.tasks;

  return {
    'agentTasks:list': async (req) => {
      if (req.mode === 'impromptu') {
        const list = impTasks().list(requireConvId(req.conversationId)).map(toImpromptuTaskView);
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
      if (req.mode === 'impromptu') {
        const convId = requireConvId(req.conversationId);
        const tasks = impTasks().setTasks(convId, req.tasks.map(toImpromptuItem)).map(toImpromptuTaskView);
        notifyTaskUpdated(deps, { mode: 'impromptu', scopeKey: `impromptu:${convId}`, conversationId: convId, action: 'set', tasks, editSummary: `Replaced task list (${tasks.length} items)` });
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
      if (req.mode === 'impromptu') {
        const convId = requireConvId(req.conversationId);
        const task = toImpromptuTaskView(impTasks().create(convId, toImpromptuItem({ ...raw, title })));
        const tasks = impTasks().list(convId).map(toImpromptuTaskView);
        notifyTaskUpdated(deps, { mode: 'impromptu', scopeKey: `impromptu:${convId}`, conversationId: convId, action: 'create', task, tasks, editSummary: `Added task "${task.title}"` });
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
      if (req.mode === 'impromptu') {
        assertChecklistOnly(patch as unknown as Record<string, unknown>, 'update');
        const cur = impTasks().get(req.taskId);
        if (!cur) throw new Error(`Unknown impromptu task "${req.taskId}".`);
        if (req.conversationId && cur.conversationId !== req.conversationId.trim()) throw new Error('Task does not belong to this conversation.');
        const task = toImpromptuTaskView(impTasks().update(req.taskId, patch as ImpromptuTaskPatchInput));
        const tasks = impTasks().list(cur.conversationId).map(toImpromptuTaskView);
        notifyTaskUpdated(deps, { mode: 'impromptu', scopeKey: `impromptu:${cur.conversationId}`, conversationId: cur.conversationId, action: 'update', task, tasks, editSummary: `Updated task "${task.title}" (${task.status})` });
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
      if (req.mode === 'impromptu') {
        const convId = requireConvId(req.conversationId);
        const tasks = impTasks().reorder(convId, req.orderedIds).map(toImpromptuTaskView);
        notifyTaskUpdated(deps, { mode: 'impromptu', scopeKey: `impromptu:${convId}`, conversationId: convId, action: 'reorder', tasks, editSummary: `Reordered ${tasks.length} tasks` });
        return { tasks };
      }
      const { rt, wsId } = resolveProjectScope(deps, req.workspaceId);
      const nodeId = req.nodeId ?? null;
      const tasks = rt.tasksRepo.reorderTasks(rt.projectId, nodeId, req.orderedIds).map(toProjectTaskView);
      notifyTaskUpdated(deps, { mode: 'project', scopeKey: `project:${wsId}:${nodeId ?? 'workspace'}`, workspaceId: wsId, projectId: rt.projectId, nodeId, action: 'reorder', tasks, editSummary: `Reordered ${tasks.length} tasks` });
      return { tasks };
    },

    'agentTasks:delete': async (req) => {
      if (req.mode === 'impromptu') {
        const cur = impTasks().get(req.taskId);
        const convId = req.conversationId?.trim() || cur?.conversationId;
        if (!cur || !convId) return { deleted: false, taskId: req.taskId, tasks: convId ? impTasks().list(convId).map(toImpromptuTaskView) : [] };
        if (cur.conversationId !== convId) throw new Error('Task does not belong to this conversation.');
        const deleted = impTasks().delete(req.taskId), tasks = impTasks().list(convId).map(toImpromptuTaskView);
        if (deleted) notifyTaskUpdated(deps, { mode: 'impromptu', scopeKey: `impromptu:${convId}`, conversationId: convId, action: 'delete', deletedTaskId: req.taskId, tasks, editSummary: `Deleted task "${cur.title}"` });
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
