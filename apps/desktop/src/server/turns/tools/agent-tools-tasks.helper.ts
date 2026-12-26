/**
 * @fileoverview Mode-scoped Agent Task System tools (`set_tasks`, `update_task`, `list_tasks`),
 * static behavioral prompt guidance, live status emission, and `DaemonEventBus` publishing.
 */
import { isQuickChatMode } from '../../../ipc/harness-contracts.ts';
import type { NormalizedToolCall, NormalizedToolDefinition } from '../../../../../../packages/shared-types/src/index.ts';
import type { SetTaskItemInput, TaskOwnerKind, TaskPatchInput, TaskStatus, WorkspaceTasksRepository } from '../../../../../../packages/storage/src/index.ts';
import type { DaemonEventBus } from '../../daemon/daemon-event-bus.ts';
import type { QuickChatTaskItemInput, QuickChatTaskPatchInput, QuickChatTaskStatus, QuickChatTasksStore } from '../../registry/quick-chat-tasks-store.ts';
import { def } from './agent-tools-schemas.helper.ts';

export const TASK_TOOL_GUIDE = 'Skip tasks for 1-2 step answers; call set_tasks upfront for 3+ steps; transition tasks in_progress -> completed/failed/blocked live as work runs; never mark a task completed unless verified.';

const STATUS_ENUM = ['pending', 'in_progress', 'blocked', 'completed', 'skipped', 'failed'] as const;
const OWNER_ENUM = ['user', 'node', 'subagent'] as const;
const VALID_STATUSES = new Set<string>(STATUS_ENUM);
const VALID_OWNERS = new Set<string>(OWNER_ENUM);

const CHECKLIST_ITEM_PROPS = {
  id: { type: 'string', description: 'Optional stable task ID.' }, title: { type: 'string', description: 'Concise task title.' },
  description: { type: 'string', description: 'Optional task details.' }, sortOrder: { type: 'number', description: 'Optional zero-based display order.' },
  status: { type: 'string', enum: [...STATUS_ENUM], description: 'Task status (default "pending").' },
  resultSummary: { type: 'string', description: 'Optional concise verification or failure summary.' },
};
const GRAPH_ITEM_PROPS = {
  ...CHECKLIST_ITEM_PROPS, parentTaskId: { type: 'string', description: 'Optional parent task ID.' },
  ownerKind: { type: 'string', enum: [...OWNER_ENUM], description: 'Task owner kind (default "node").' },
  ownerId: { type: 'string', description: 'Optional owner node or subagent ID.' },
  blockedBy: { type: 'array', items: { type: 'string' }, description: 'Optional blocker task IDs that must complete or skip first.' },
};
const CHECKLIST_UPDATE_PROPS = {
  taskId: { type: 'string', description: 'Existing task ID to update.' }, title: { type: 'string', description: 'Updated task title.' },
  description: { type: 'string', description: 'Updated task description.' }, sortOrder: { type: 'number', description: 'Updated sort order.' },
  status: { type: 'string', enum: [...STATUS_ENUM], description: 'New task status.' },
  resultSummary: { type: 'string', description: 'Concise verification or failure summary.' },
};

export const PROJECT_TASK_TOOLS: NormalizedToolDefinition[] = [
  def('set_tasks', 'Create or replace the ordered task graph for this conversation node (replaces all existing tasks for this node; call list_tasks first and include existing tasks if appending).', { tasks: { type: 'array', description: 'Ordered list of tasks to persist.', items: { type: 'object', properties: GRAPH_ITEM_PROPS, required: ['title'] } } }, ['tasks']),
  def('update_task', 'Update status, summary, hierarchy, owner, or blockers of an existing task by taskId.', {
    ...CHECKLIST_UPDATE_PROPS, parentTaskId: { type: 'string', description: 'Updated parent task ID (or empty string to clear).' },
    ownerKind: { type: 'string', enum: [...OWNER_ENUM], description: 'Updated owner kind.' }, ownerId: { type: 'string', description: 'Updated owner ID.' },
    blockedBy: { type: 'array', items: { type: 'string' }, description: 'Updated blocker task IDs.' },
  }, ['taskId']),
  def('list_tasks', 'List tasks for the current conversation node or the full project workspace.', {
    scope: { type: 'string', enum: ['node', 'workspace'], description: 'Query current node (default "node") or all workspace tasks.' },
    status: { type: 'string', enum: [...STATUS_ENUM], description: 'Optional status filter.' },
  }),
];

export const QUICK_CHAT_TASK_TOOLS: NormalizedToolDefinition[] = [
  def('set_tasks', 'Create or replace the ordered checklist tasks for this quick chat chat (replaces all existing tasks for this chat; call list_tasks first and include existing tasks if appending).', { tasks: { type: 'array', description: 'Ordered checklist items to persist.', items: { type: 'object', properties: CHECKLIST_ITEM_PROPS, required: ['title'] } } }, ['tasks']),
  def('update_task', 'Update status, title, description, sortOrder, or resultSummary of an existing quick chat checklist task.', CHECKLIST_UPDATE_PROPS, ['taskId']),
  def('list_tasks', 'List checklist tasks for the current quick chat conversation.', { status: { type: 'string', enum: [...STATUS_ENUM], description: 'Optional status filter.' } }),
];

/** Minimal execution context subset required by Agent Task System tools. */
export interface TaskToolExecContext {
  mode: 'project' | 'quick_chat'; workspaceId?: string; projectId?: string; nodeId?: string; conversationId?: string;
  tasksRepo?: WorkspaceTasksRepository; quickChatTasks?: QuickChatTasksStore; eventBus?: DaemonEventBus;
  emitStatus?: (payload: Record<string, unknown>) => void;
  agentId?: string; agentName?: string; swarmId?: string | null; swarmParentNodeId?: string;
}

const TASK_TOOL_NAMES = new Set(['set_tasks', 'update_task', 'list_tasks']);
export const isTaskTool = (name: string): boolean => TASK_TOOL_NAMES.has(name);
const isTaskToolQc = (m: string) => isQuickChatMode(m);
const scopeKeyOf = (c: TaskToolExecContext) => isTaskToolQc(c.mode) ? `quick_chat:${c.conversationId ?? 'default'}` : `project:${c.workspaceId ?? c.projectId ?? 'default'}:${c.nodeId ?? 'root'}`;
const optStr = (v: unknown): string | undefined => typeof v === 'string' ? v : undefined;
const optNum = (v: unknown): number | undefined => typeof v === 'number' && Number.isFinite(v) ? v : undefined;
const optStatus = (v: unknown): TaskStatus | undefined => {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !VALID_STATUSES.has(v)) throw new Error(`Invalid task status "${String(v)}".`);
  return v as TaskStatus;
};
const optOwner = (v: unknown): TaskOwnerKind | undefined => {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !VALID_OWNERS.has(v)) throw new Error(`Invalid ownerKind "${String(v)}".`);
  return v as TaskOwnerKind;
};
const assertChecklistOnly = (obj: Record<string, unknown>, op: string): void => {
  for (const k of ['parentTaskId', 'blockedBy', 'ownerKind', 'ownerId']) {
    if (obj[k] !== undefined) throw new Error(`Invalid ${op} in Quick Chat mode: checklist tasks do not support "${k}".`);
  }
};
const assertProjectScope = (ctx: TaskToolExecContext, args: Record<string, unknown>): void => {
  if (args.projectId !== undefined && (ctx.mode === 'quick_chat' || String(args.projectId) !== ctx.projectId)) {
    throw new Error('Cross-project task mutation or query is not permitted.');
  }
  if (args.nodeId !== undefined && (ctx.mode === 'quick_chat' || (ctx.nodeId && String(args.nodeId) !== ctx.nodeId))) {
    throw new Error('Cross-node task mutation or query is not permitted.');
  }
};
const emitUpdated = (ctx: TaskToolExecContext, action: 'set_tasks' | 'update_task', tasks: unknown[], task?: unknown): void => {
  const scopeKey = scopeKeyOf(ctx);
  ctx.emitStatus?.({ state: 'TASK_LIST_UPDATED', scopeKey, tasks });
  if (task) ctx.emitStatus?.({ state: 'TASK_MILESTONE', task });
  ctx.eventBus?.publish({
    topic: 'task.updated', source: 'agent-tools-tasks',
    ...(ctx.workspaceId ? { workspaceId: ctx.workspaceId } : {}),
    payload: { mode: ctx.mode, scopeKey, projectId: ctx.projectId ?? null, nodeId: ctx.nodeId ?? null, conversationId: ctx.conversationId ?? null, action, tasks, ...(task ? { task } : {}) },
  });
};

/** Creates or replaces the ordered task list for the active project node or quick chat chat. */
export function runSetTasks(ctx: TaskToolExecContext, args: Record<string, unknown>): string {
  assertProjectScope(ctx, args);
  if (!Array.isArray(args.tasks)) throw new Error('set_tasks requires a "tasks" array.');
  const rawItems = args.tasks.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Each task item must be an object.');
    const obj = entry as Record<string, unknown>, title = String(obj.title ?? '').trim();
    if (!title) throw new Error('Each task item requires a non-empty title.');
    if (ctx.mode === 'quick_chat') assertChecklistOnly(obj, 'set_tasks');
    return { obj, title, status: optStatus(obj.status) };
  });
  if (ctx.mode === 'quick_chat') {
    if (!ctx.quickChatTasks || !ctx.conversationId) throw new Error('quickChatTasks store and conversationId are required in Quick Chat mode.');
    const items: QuickChatTaskItemInput[] = rawItems.map(({ obj, title, status }) => ({ id: optStr(obj.id), title, description: optStr(obj.description), status: status as QuickChatTaskStatus | undefined, sortOrder: optNum(obj.sortOrder), resultSummary: obj.resultSummary === null ? null : optStr(obj.resultSummary) }));
    const tasks = ctx.quickChatTasks.setTasks(ctx.conversationId, items);
    emitUpdated(ctx, 'set_tasks', tasks, tasks.find((t) => t.status === 'in_progress'));
    return JSON.stringify({ ok: true, scopeKey: scopeKeyOf(ctx), tasks });
  }
  if (!ctx.tasksRepo || !ctx.projectId || !ctx.nodeId) throw new Error('tasksRepo, projectId, and nodeId are required for project set_tasks.');
  const items: SetTaskItemInput[] = rawItems.map(({ obj, title, status }) => ({
    id: optStr(obj.id), title, description: optStr(obj.description), status, sortOrder: optNum(obj.sortOrder),
    parentTaskId: obj.parentTaskId === null || obj.parentTaskId === '' ? null : optStr(obj.parentTaskId),
    ownerKind: optOwner(obj.ownerKind), ownerId: obj.ownerId === null ? null : optStr(obj.ownerId),
    resultSummary: obj.resultSummary === null ? null : optStr(obj.resultSummary),
    blockedBy: Array.isArray(obj.blockedBy) ? obj.blockedBy.map((b) => String(b)) : undefined,
  }));
  const tasks = ctx.tasksRepo.setTasks({ projectId: ctx.projectId, nodeId: ctx.nodeId, tasks: items });
  emitUpdated(ctx, 'set_tasks', tasks, tasks.find((t) => t.status === 'in_progress'));
  return JSON.stringify({ ok: true, scopeKey: scopeKeyOf(ctx), tasks });
}

/** Updates fields, status, or blockers on an existing task in the active project or quick chat chat. */
export function runUpdateTask(ctx: TaskToolExecContext, args: Record<string, unknown>): string {
  assertProjectScope(ctx, args);
  const taskId = String(args.taskId ?? '').trim();
  if (!taskId) throw new Error('update_task requires a non-empty taskId.');
  const nextTitle = args.title !== undefined ? String(args.title).trim() : undefined;
  if (args.title !== undefined && !nextTitle) throw new Error('Task title cannot be empty.');
  const status = optStatus(args.status), sortOrder = optNum(args.sortOrder);
  const basePatch = {
    ...(nextTitle !== undefined ? { title: nextTitle } : {}), ...(args.description !== undefined ? { description: String(args.description) } : {}),
    ...(status !== undefined ? { status } : {}), ...(sortOrder !== undefined ? { sortOrder } : {}),
    ...(args.resultSummary !== undefined ? { resultSummary: args.resultSummary === null ? null : String(args.resultSummary) } : {}),
  };
  if (ctx.mode === 'quick_chat') {
    assertChecklistOnly(args, 'update_task');
    if (!ctx.quickChatTasks || !ctx.conversationId) throw new Error('quickChatTasks store and conversationId are required in Quick Chat mode.');
    const cur = ctx.quickChatTasks.get(taskId);
    if (!cur) throw new Error(`Unknown quick chat task "${taskId}".`);
    if (cur.conversationId !== ctx.conversationId) throw new Error(`Task "${taskId}" does not belong to this conversation.`);
    const task = ctx.quickChatTasks.update(taskId, basePatch as QuickChatTaskPatchInput), tasks = ctx.quickChatTasks.list(ctx.conversationId);
    emitUpdated(ctx, 'update_task', tasks, task);
    return JSON.stringify({ ok: true, scopeKey: scopeKeyOf(ctx), task, tasks });
  }
  if (!ctx.tasksRepo || !ctx.projectId) throw new Error('tasksRepo and projectId are required for project update_task.');
  const cur = ctx.tasksRepo.getTaskById(taskId);
  if (!cur) throw new Error(`Unknown workspace task "${taskId}".`);
  if (cur.projectId !== ctx.projectId) throw new Error(`Task "${taskId}" does not belong to the active project.`);
  const swarmAllowed = Boolean(ctx.swarmId && ((ctx.agentId && cur.ownerId === ctx.agentId) || (ctx.agentName && (cur.ownerId === ctx.agentName || cur.ownerId === `@${ctx.agentName}`)) || (ctx.swarmParentNodeId && cur.nodeId === ctx.swarmParentNodeId)));
  if (ctx.nodeId && cur.nodeId !== ctx.nodeId && !swarmAllowed) throw new Error('Cannot update a task belonging to another conversation node.');
  const patch: TaskPatchInput = {
    ...basePatch, ...(args.parentTaskId !== undefined ? { parentTaskId: args.parentTaskId === null || args.parentTaskId === '' ? null : String(args.parentTaskId) } : {}),
    ...(args.ownerKind !== undefined ? { ownerKind: optOwner(args.ownerKind) } : {}), ...(args.ownerId !== undefined ? { ownerId: args.ownerId === null ? null : String(args.ownerId) } : {}),
    ...(args.blockedBy !== undefined ? { blockedBy: Array.isArray(args.blockedBy) ? args.blockedBy.map((b) => String(b)) : [] } : {}),
  };
  const task = ctx.tasksRepo.updateTask(taskId, patch), tasks = ctx.tasksRepo.listTasks({ projectId: ctx.projectId, ...(cur.nodeId !== undefined ? { nodeId: cur.nodeId } : {}) });
  emitUpdated(ctx, 'update_task', tasks, task);
  return JSON.stringify({ ok: true, scopeKey: scopeKeyOf(ctx), task, tasks });
}

/** Lists tasks for the active quick chat chat or project node/workspace. */
export function runListTasks(ctx: TaskToolExecContext, args: Record<string, unknown>): string {
  assertProjectScope(ctx, args);
  const status = optStatus(args.status);
  if (ctx.mode === 'quick_chat') {
    if (args.scope === 'workspace') throw new Error('Workspace-scoped task queries are not permitted in Quick Chat mode.');
    if (!ctx.quickChatTasks || !ctx.conversationId) throw new Error('quickChatTasks store and conversationId are required in Quick Chat mode.');
    const all = ctx.quickChatTasks.list(ctx.conversationId), tasks = status ? all.filter((t) => t.status === status) : all;
    return JSON.stringify({ ok: true, scopeKey: scopeKeyOf(ctx), tasks });
  }
  if (!ctx.tasksRepo || !ctx.projectId) throw new Error('tasksRepo and projectId are required for project list_tasks.');
  const scope = args.scope === 'workspace' ? 'workspace' : 'node';
  if (scope === 'node' && !ctx.nodeId) throw new Error('nodeId is required for node-scoped list_tasks.');
  const tasks = ctx.tasksRepo.listTasks({ projectId: ctx.projectId, ...(scope === 'node' ? { nodeId: ctx.nodeId! } : {}), ...(status ? { status } : {}) });
  return JSON.stringify({ ok: true, scopeKey: scopeKeyOf(ctx), scope, tasks });
}

/** Dispatches `set_tasks`, `update_task`, or `list_tasks` and returns JSON string output. */
export function executeTaskTool(rawCtx: TaskToolExecContext, call: NormalizedToolCall): string {
  const ctx = isTaskToolQc(rawCtx.mode) ? { ...rawCtx, mode: 'quick_chat' as const } : rawCtx; // DEV_COMPAT(MX-141)
  const args = call.arguments ?? {};
  if (call.name === 'set_tasks') return runSetTasks(ctx, args);
  if (call.name === 'update_task') return runUpdateTask(ctx, args);
  if (call.name === 'list_tasks') return runListTasks(ctx, args);
  throw new Error(`Unknown task tool "${call.name}".`);
}
