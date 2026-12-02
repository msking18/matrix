/**
 * @fileoverview Types, row mapping, cycle detection, readiness computation,
 * and branch-clone remapping helpers for `WorkspaceTasksRepository`.
 */
import { randomUUID } from 'node:crypto';

export type TaskStatus = 'pending' | 'in_progress' | 'blocked' | 'completed' | 'skipped' | 'failed';
export type TaskOwnerKind = 'user' | 'node' | 'subagent';
export type SqlRow = Record<string, unknown>;

export const TERMINAL_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set(['completed', 'skipped', 'failed']);
const READY_BLOCKER_STATUSES: ReadonlySet<TaskStatus> = new Set(['completed', 'skipped']);

/** Hydrated workspace task graph node including blockers and computed readiness. */
export interface WorkspaceTaskRecord {
  id: string;
  projectId: string;
  nodeId: string | null;
  parentTaskId: string | null;
  title: string;
  description: string;
  status: TaskStatus;
  ownerKind: TaskOwnerKind;
  ownerId: string | null;
  sortOrder: number;
  resultSummary: string | null;
  sourceKind: string | null;
  sourceId: string | null;
  blockedBy: string[];
  isReady: boolean;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

/** Input item for batch-creating or replacing tasks via `setTasks`. */
export interface SetTaskItemInput {
  id?: string;
  parentTaskId?: string | null;
  title: string;
  description?: string;
  status?: TaskStatus;
  ownerKind?: TaskOwnerKind;
  ownerId?: string | null;
  sortOrder?: number;
  resultSummary?: string | null;
  sourceKind?: string | null;
  sourceId?: string | null;
  blockedBy?: string[];
}

/** Input fields for creating a single workspace task. */
export interface CreateTaskInput extends SetTaskItemInput {
  projectId: string;
  nodeId?: string | null;
}

/** Partial patch fields accepted by `updateTask`. */
export interface TaskPatchInput {
  parentTaskId?: string | null;
  title?: string;
  description?: string;
  status?: TaskStatus;
  ownerKind?: TaskOwnerKind;
  ownerId?: string | null;
  sortOrder?: number;
  resultSummary?: string | null;
  blockedBy?: string[];
}

/** Filter parameters accepted by `listTasks`. */
export interface ListTasksFilter {
  projectId: string;
  nodeId?: string | null;
  status?: TaskStatus | TaskStatus[];
}

/** Validates that `edgesByTaskId` (`taskId -> blockedBy[]`) is a DAG with no self-loops or cycles. */
export function detectDependencyCycle(edgesByTaskId: ReadonlyMap<string, readonly string[]>): void {
  const state = new Map<string, 0 | 1 | 2>();
  const visit = (taskId: string): void => {
    const cur = state.get(taskId) ?? 0;
    if (cur === 1) throw new Error(`Dependency cycle detected involving task "${taskId}"`);
    if (cur === 2) return;
    state.set(taskId, 1);
    for (const blockerId of edgesByTaskId.get(taskId) ?? []) {
      if (blockerId === taskId) {
        throw new Error(`Dependency cycle detected: task "${taskId}" cannot depend on itself`);
      }
      visit(blockerId);
    }
    state.set(taskId, 2);
  };
  for (const taskId of edgesByTaskId.keys()) visit(taskId);
}

/** Returns `true` only when `status === 'pending'` and every blocker is `completed` or `skipped`. */
export function computeTaskReadiness(
  status: TaskStatus,
  blockedBy: readonly string[],
  statusById: ReadonlyMap<string, TaskStatus>,
): boolean {
  if (status !== 'pending') return false;
  return blockedBy.every((blockerId) => {
    const blockerStatus = statusById.get(blockerId);
    return blockerStatus !== undefined && READY_BLOCKER_STATUSES.has(blockerStatus);
  });
}

/** Maps a SQLite `workspace_tasks` row into a hydrated {@link WorkspaceTaskRecord}. */
export function mapTaskRow(
  row: SqlRow,
  blockedBy: string[],
  statusById: ReadonlyMap<string, TaskStatus>,
): WorkspaceTaskRecord {
  const status = String(row.status) as TaskStatus;
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    nodeId: row.node_id != null ? String(row.node_id) : null,
    parentTaskId: row.parent_task_id != null ? String(row.parent_task_id) : null,
    title: String(row.title),
    description: String(row.description ?? ''),
    status,
    ownerKind: String(row.owner_kind ?? 'node') as TaskOwnerKind,
    ownerId: row.owner_id != null ? String(row.owner_id) : null,
    sortOrder: Number(row.sort_order ?? 0),
    resultSummary: row.result_summary != null ? String(row.result_summary) : null,
    sourceKind: row.source_kind != null ? String(row.source_kind) : null,
    sourceId: row.source_id != null ? String(row.source_id) : null,
    blockedBy,
    isReady: computeTaskReadiness(status, blockedBy, statusById),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    completedAt: row.completed_at != null ? String(row.completed_at) : null,
  };
}

/**
 * Clones non-terminal tasks for a new branch/handoff/fork target node, normalizing
 * `in_progress` to `pending`, remapping intra-branch `parentTaskId` & `blockedBy`,
 * and dropping blockers outside the cloned non-terminal set.
 */
export function remapClonedTasks(
  sourceTasks: readonly WorkspaceTaskRecord[],
  targetNodeId: string,
  sourceKind = 'branch_clone',
  now = new Date().toISOString(),
): WorkspaceTaskRecord[] {
  const incomplete = sourceTasks.filter((t) => !TERMINAL_TASK_STATUSES.has(t.status));
  const idMap = new Map<string, string>();
  for (const t of incomplete) idMap.set(t.id, randomUUID());

  const statusById = new Map<string, TaskStatus>();
  for (const t of incomplete) {
    const nextStatus: TaskStatus = t.status === 'in_progress' ? 'pending' : t.status;
    statusById.set(idMap.get(t.id)!, nextStatus);
  }

  return incomplete.map((t, index) => {
    const newId = idMap.get(t.id)!;
    const nextStatus = statusById.get(newId)!;
    const blockedBy = t.blockedBy.filter((bid) => idMap.has(bid)).map((bid) => idMap.get(bid)!);
    const parentTaskId = t.parentTaskId && idMap.has(t.parentTaskId) ? idMap.get(t.parentTaskId)! : null;
    const ownerId = t.ownerKind === 'node' && t.ownerId === t.nodeId ? targetNodeId : t.ownerId;
    return {
      id: newId,
      projectId: t.projectId,
      nodeId: targetNodeId,
      parentTaskId,
      title: t.title,
      description: t.description,
      status: nextStatus,
      ownerKind: t.ownerKind,
      ownerId,
      sortOrder: index,
      resultSummary: t.resultSummary,
      sourceKind,
      sourceId: t.id,
      blockedBy,
      isReady: computeTaskReadiness(nextStatus, blockedBy, statusById),
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
  });
}
