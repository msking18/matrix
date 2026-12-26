/**
 * @fileoverview Prefix-cache-safe `<turn_context>` task formatting, mid-run user task edit
 * synchronization (`TaskMutationTracker`), and end-of-turn `in_progress` auto-reconciliation.
 */
import type { ChatMessage } from '../../../../../../packages/shared-types/src/index.ts';
import type { WorkspaceTasksRepository } from '../../../../../../packages/storage/src/index.ts';
import type { TurnStreamEventType } from '../../../ipc/harness-contracts.ts';
import type { DaemonEventBus } from '../../daemon/daemon-event-bus.ts';
import type { QuickChatTasksStore } from '../../registry/quick-chat-tasks-store.ts';

/** Minimal task fields needed to render compact `<turn_context>` task summaries. */
export interface TurnTaskSummaryItem {
  id: string;
  title: string;
  description?: string;
  status: string;
  isReady?: boolean;
  blockedBy?: readonly string[];
}

const ACTIVE_STATUSES = new Set(['in_progress', 'pending', 'blocked']);

/** Queues mid-run user task mutation summaries per `scopeKey` for step-boundary injection. */
export class TaskMutationTracker {
  private readonly pending = new Map<string, string[]>();

  /** Queues a concise user task edit summary for `scopeKey`. */
  recordUserEdit(scopeKey: string, summary: string): void {
    const clean = summary.trim();
    if (!scopeKey || !clean) return;
    const list = this.pending.get(scopeKey) ?? [];
    list.push(clean);
    this.pending.set(scopeKey, list);
  }

  /** Drains and returns all queued user edit summaries for `scopeKey` in FIFO order. */
  consumeUserEdits(scopeKey: string): string[] {
    const list = this.pending.get(scopeKey);
    if (!list || list.length === 0) return [];
    this.pending.delete(scopeKey);
    return list;
  }

  /** Clears any queued edits for `scopeKey`. */
  clearScope(scopeKey: string): void {
    this.pending.delete(scopeKey);
  }
}

/** Formats active (`in_progress` / `pending` / `blocked`) tasks as bounded `<turn_context>` text. */
export function formatTaskTurnContext(tasks: readonly TurnTaskSummaryItem[] | undefined, maxChars = 1500): string {
  if (!tasks?.length || maxChars <= 0) return '';
  const active = tasks.filter((t) => ACTIVE_STATUSES.has(t.status));
  if (active.length === 0) return '';
  const doneCount = tasks.length - active.length;
  const header = `Active Tasks (${active.length} active${doneCount > 0 ? `, ${doneCount} done` : ''}):`;
  const lines = [header];
  let total = header.length;

  for (let i = 0; i < active.length; i++) {
    const t = active[i]!;
    const meta = [`id:${t.id}`];
    if (t.status === 'pending' && t.isReady) meta.push('ready');
    if (t.blockedBy?.length) meta.push(`blockedBy:${t.blockedBy.join(',')}`);
    const descFlat = (t.description ?? '').replace(/\s+/g, ' ').trim();
    const descSuffix = descFlat ? ` — ${descFlat.length > 80 ? `${descFlat.slice(0, 79)}…` : descFlat}` : '';
    const line = `- [${t.status}] ${t.title} (${meta.join(', ')})${descSuffix}`;
    const suffix = i < active.length - 1 ? `\n... (+${active.length - i} more)` : '';
    if (total + 1 + line.length + suffix.length > maxChars && lines.length > 1) {
      lines.push(`... (+${active.length - i} more)`);
      break;
    }
    lines.push(line);
    total += 1 + line.length;
  }
  const out = lines.join('\n');
  return out.length > maxChars ? out.slice(0, maxChars) : out;
}

/** Builds a one-shot `<system_reminder>` when a turn tries to exit with `in_progress` tasks left open. */
export function buildPreExitTaskUpdateNudge(tasks: readonly TurnTaskSummaryItem[] | undefined): string | null {
  const active = (tasks ?? []).filter((t) => t.status === 'in_progress');
  if (active.length === 0) return null;
  const shown = active.slice(0, 6).map((t) => `- [id:${t.id}] ${t.title}`);
  if (active.length > 6) shown.push(`- … (+${active.length - 6} more)`);
  return [
    '<system_reminder>',
    `You still have ${active.length} task(s) marked in_progress:`,
    ...shown,
    'Before concluding, call update_task to mark each finished/failed/blocked task accurately (with a brief resultSummary), then provide your final response.',
    '</system_reminder>',
  ].join('\n');
}

/** Loads current tasks for the active Project node or Quick Chat conversation scope. */
export function loadScopeTasks(params: {
  mode: 'project' | 'quick_chat';
  ws?: { tasksRepo?: WorkspaceTasksRepository } | null;
  quickChatTasks?: QuickChatTasksStore;
  projectId?: string;
  nodeId?: string;
  conversationId?: string;
}): TurnTaskSummaryItem[] | undefined {
  if (params.mode === 'project') {
    if (!params.ws?.tasksRepo || !params.projectId || !params.nodeId) return undefined;
    return params.ws.tasksRepo.listTasks({ projectId: params.projectId, nodeId: params.nodeId });
  }
  if (!params.quickChatTasks || !params.conversationId) return undefined;
  return params.quickChatTasks.list(params.conversationId);
}

/** Pushes a compact `<turn_context>` user delta message when pending mid-turn user task edits exist. */
export function injectMidTurnTaskEdits(params: {
  tracker: TaskMutationTracker;
  scopeKey: string;
  messages: ChatMessage[];
  tasks?: readonly TurnTaskSummaryItem[] | (() => readonly TurnTaskSummaryItem[] | undefined);
  emit?: (eventType: TurnStreamEventType, payload: Record<string, unknown>) => void;
}): number {
  const edits = params.tracker.consumeUserEdits(params.scopeKey);
  if (edits.length === 0) return 0;
  const resolvedTasks = typeof params.tasks === 'function' ? params.tasks() : params.tasks;
  const taskBlock = formatTaskTurnContext(resolvedTasks);
  const body = ['User updated the task list mid-turn:', ...edits.map((e) => `- ${e}`), taskBlock].filter(Boolean).join('\n');
  params.messages.push({ role: 'user', content: `<turn_context>\n${body}\n</turn_context>` });
  params.emit?.('status', { state: 'TASKS_SYNCED_MID_TURN', scopeKey: params.scopeKey, edits });
  return edits.length;
}

/** Reconciles any dangling `in_progress` tasks at turn end and notifies live UI + `DaemonEventBus`. */
export function reconcileTurnTasksOnEnd(params: {
  mode: 'project' | 'quick_chat';
  ws?: { workspaceId?: string; tasksRepo?: WorkspaceTasksRepository } | null;
  workspaceId?: string;
  quickChatTasks?: QuickChatTasksStore;
  projectId?: string;
  nodeId?: string;
  conversationId?: string;
  scopeKey: string;
  eventBus?: DaemonEventBus;
  emit?: (eventType: TurnStreamEventType, payload: Record<string, unknown>) => void;
  nextStatus?: 'pending' | 'failed';
}): Array<{ id: string }> {
  const nextStatus = params.nextStatus ?? 'pending';
  if (params.mode === 'project') {
    const repo = params.ws?.tasksRepo;
    if (!repo || !params.projectId || !params.nodeId) return [];
    const changed = repo.reconcileDanglingInProgress(params.projectId, params.nodeId, nextStatus);
    if (changed.length === 0) return [];
    const tasks = repo.listTasks({ projectId: params.projectId, nodeId: params.nodeId });
    const wsId = params.workspaceId ?? params.ws?.workspaceId;
    params.emit?.('status', { state: 'TASK_LIST_UPDATED', scopeKey: params.scopeKey, tasks });
    params.eventBus?.publish({
      topic: 'task.updated',
      source: 'turn-tasks-sync',
      ...(wsId ? { workspaceId: wsId } : {}),
      payload: {
        mode: 'project', scopeKey: params.scopeKey, projectId: params.projectId,
        nodeId: params.nodeId, conversationId: null, action: 'reconcile',
        tasks, reconciledIds: changed.map((t) => t.id),
      },
    });
    return changed;
  }
  if (!params.quickChatTasks || !params.conversationId) return [];
  const changed = params.quickChatTasks.reconcileDanglingInProgress(params.conversationId, nextStatus);
  if (changed.length === 0) return [];
  const tasks = params.quickChatTasks.list(params.conversationId);
  params.emit?.('status', { state: 'TASK_LIST_UPDATED', scopeKey: params.scopeKey, tasks });
  params.eventBus?.publish({
    topic: 'task.updated',
    source: 'turn-tasks-sync',
    payload: {
      mode: 'quick_chat', scopeKey: params.scopeKey, projectId: null,
      nodeId: null, conversationId: params.conversationId, action: 'reconcile',
      tasks, reconciledIds: changed.map((t) => t.id),
    },
  });
  return changed;
}
