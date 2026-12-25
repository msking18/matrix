/**
 * @fileoverview SQLite repository for the workspace task graph (`workspace_tasks` and
 * `task_dependencies`), readiness evaluation, cycle rejection, reconciliation, and branch cloning.
 */
import { randomUUID } from 'node:crypto';
import type { MatrixDatabase } from '../connection.ts';
import {
  detectDependencyCycle, mapTaskRow, remapClonedTasks, TERMINAL_TASK_STATUSES,
  type CreateTaskInput, type ListTasksFilter, type SetTaskItemInput, type SqlRow,
  type TaskPatchInput, type TaskStatus, type WorkspaceTaskRecord,
} from './workspace-tasks-graph.helper.ts';

const INSERT_TASK_SQL = `INSERT INTO workspace_tasks (id, project_id, node_id, parent_task_id, title, description, status, owner_kind, owner_id, sort_order, result_summary, source_kind, source_id, created_at, updated_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const INSERT_DEP_SQL = 'INSERT OR IGNORE INTO task_dependencies (task_id, blocked_by_task_id) VALUES (?, ?)';
const uniqueIds = (ids?: readonly string[]): string[] =>
  ids ? Array.from(new Set(ids.filter((id) => id.trim().length > 0))) : [];

/** Persistence repository for workspace-scoped DAG and task checklist graphs. */
export class WorkspaceTasksRepository {
  readonly #db: MatrixDatabase;
  constructor(db: MatrixDatabase) { this.#db = db; }

  /** Lists tasks matching `filter` ordered by `sort_order ASC, created_at ASC`. */
  listTasks(filter: ListTasksFilter): WorkspaceTaskRecord[] {
    const clauses = ['project_id = ?'], params: (string | number | null)[] = [filter.projectId];
    if (filter.nodeId !== undefined) { clauses.push('node_id IS ?'); params.push(filter.nodeId); }
    if (filter.status !== undefined) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      if (statuses.length === 0) return [];
      clauses.push(`status IN (${statuses.map(() => '?').join(', ')})`);
      params.push(...statuses);
    }
    const rows = this.#db.raw
      .prepare(`SELECT * FROM workspace_tasks WHERE ${clauses.join(' AND ')} ORDER BY sort_order ASC, created_at ASC, id ASC`)
      .all(...params) as SqlRow[];
    return this.hydrateRows(rows);
  }

  /** Returns a single task with its `blockedBy` list and `isReady`, or `null` if missing. */
  getTaskById(id: string): WorkspaceTaskRecord | null {
    const row = this.#db.raw.prepare('SELECT * FROM workspace_tasks WHERE id = ?').get(id) as SqlRow | undefined;
    return row ? (this.hydrateRows([row])[0] ?? null) : null;
  }

  /** Atomically replaces all tasks for `(projectId, nodeId)` and validates dependency acyclicity. */
  setTasks(input: { projectId: string; nodeId?: string | null; tasks: SetTaskItemInput[] }): WorkspaceTaskRecord[] {
    const nodeId = input.nodeId ?? null, now = new Date().toISOString();
    return this.#db.transaction(() => {
      this.#db.raw.prepare('DELETE FROM workspace_tasks WHERE project_id = ? AND node_id IS ?').run(input.projectId, nodeId);
      const taken = new Set((this.#db.raw.prepare('SELECT id FROM workspace_tasks').all() as Array<{ id: string }>).map((r) => String(r.id)));
      const idMap = new Map<string, string>();
      const scopePrefix = (nodeId ?? input.projectId).replace(/^(?:node-conv-|node-|proj-)/i, '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 8) || 'node';
      const resolveId = (rawId: string | undefined): string => {
        const raw = rawId?.trim() || '';
        if (!raw) { const u = randomUUID(); taken.add(u); return u; }
        let cand = raw;
        if (taken.has(cand)) {
          cand = `${scopePrefix}:${raw}`;
          for (let n = 2; taken.has(cand); n += 1) cand = `${scopePrefix}:${raw}-${n}`;
        }
        taken.add(cand);
        if (!idMap.has(raw)) idMap.set(raw, cand);
        return cand;
      };
      const resolvedIds = input.tasks.map((item) => resolveId(item.id));
      const mapRef = (ref: string | null | undefined): string | null => {
        const clean = ref?.trim() || '';
        return clean ? (idMap.get(clean) ?? clean) : null;
      };
      const prepared = input.tasks.map((item, idx) => ({
        id: resolvedIds[idx]!, parentTaskId: mapRef(item.parentTaskId),
        title: item.title.trim(), description: item.description ?? '',
        status: (item.status ?? 'pending') as TaskStatus, ownerKind: item.ownerKind ?? 'node',
        ownerId: item.ownerId !== undefined ? item.ownerId : nodeId, sortOrder: item.sortOrder ?? idx,
        resultSummary: item.resultSummary ?? null, sourceKind: item.sourceKind ?? null,
        sourceId: item.sourceId ?? null, blockedBy: uniqueIds(item.blockedBy?.map((b) => mapRef(b) ?? b)),
      }));
      const stmt = this.#db.raw.prepare(INSERT_TASK_SQL);
      for (const t of prepared) {
        stmt.run(t.id, input.projectId, nodeId, t.parentTaskId, t.title, t.description, t.status, t.ownerKind, t.ownerId, t.sortOrder, t.resultSummary, t.sourceKind, t.sourceId, now, now, TERMINAL_TASK_STATUSES.has(t.status) ? now : null);
      }
      const depStmt = this.#db.raw.prepare(INSERT_DEP_SQL);
      for (const t of prepared) for (const bid of t.blockedBy) depStmt.run(t.id, bid);
      detectDependencyCycle(this.loadProjectEdges(input.projectId));
      return this.listTasks({ projectId: input.projectId, nodeId });
    });
  }

  /** Creates a single task inside `(projectId, nodeId)` and validates dependency acyclicity. */
  createTask(input: CreateTaskInput): WorkspaceTaskRecord {
    const nodeId = input.nodeId ?? null, id = input.id?.trim() || randomUUID(), now = new Date().toISOString();
    const status: TaskStatus = input.status ?? 'pending', blockedBy = uniqueIds(input.blockedBy);
    return this.#db.transaction(() => {
      const sortOrder = input.sortOrder ?? this.nextSortOrder(input.projectId, nodeId);
      const completedAt = TERMINAL_TASK_STATUSES.has(status) ? now : null;
      this.#db.raw.prepare(INSERT_TASK_SQL).run(
        id, input.projectId, nodeId, input.parentTaskId ?? null, input.title.trim(), input.description ?? '',
        status, input.ownerKind ?? 'node', input.ownerId !== undefined ? input.ownerId : nodeId,
        sortOrder, input.resultSummary ?? null, input.sourceKind ?? null, input.sourceId ?? null, now, now, completedAt,
      );
      const depStmt = this.#db.raw.prepare(INSERT_DEP_SQL);
      for (const bid of blockedBy) depStmt.run(id, bid);
      detectDependencyCycle(this.loadProjectEdges(input.projectId));
      return this.getTaskById(id)!;
    });
  }

  /** Updates fields and/or `blockedBy` dependencies on an existing task atomically. */
  updateTask(taskId: string, patch: TaskPatchInput): WorkspaceTaskRecord {
    return this.#db.transaction(() => {
      const cur = this.getTaskById(taskId);
      if (!cur) throw new Error(`Unknown workspace task "${taskId}"`);
      const now = new Date().toISOString(), nextStatus = patch.status ?? cur.status;
      const completedAt = TERMINAL_TASK_STATUSES.has(nextStatus) ? (cur.completedAt ?? now) : null;
      const sets = ['updated_at = ?', 'completed_at = ?'], params: (string | number | null)[] = [now, completedAt];
      const fields: Array<[keyof TaskPatchInput, string]> = [
        ['parentTaskId', 'parent_task_id'], ['title', 'title'], ['description', 'description'], ['status', 'status'],
        ['ownerKind', 'owner_kind'], ['ownerId', 'owner_id'], ['sortOrder', 'sort_order'], ['resultSummary', 'result_summary'],
      ];
      for (const [prop, col] of fields) {
        if (patch[prop] !== undefined) {
          sets.push(`${col} = ?`);
          params.push(prop === 'title' ? String(patch[prop]).trim() : (patch[prop] as string | number | null));
        }
      }
      params.push(taskId);
      this.#db.raw.prepare(`UPDATE workspace_tasks SET ${sets.join(', ')} WHERE id = ?`).run(...params);
      if (patch.blockedBy !== undefined) {
        this.#db.raw.prepare('DELETE FROM task_dependencies WHERE task_id = ?').run(taskId);
        const depStmt = this.#db.raw.prepare(INSERT_DEP_SQL);
        for (const bid of uniqueIds(patch.blockedBy)) depStmt.run(taskId, bid);
        detectDependencyCycle(this.loadProjectEdges(cur.projectId));
      }
      return this.getTaskById(taskId)!;
    });
  }

  /** Updates `sort_order` for tasks in `(projectId, nodeId)` according to `orderedIds`. */
  reorderTasks(projectId: string, nodeId: string | null, orderedIds: string[]): WorkspaceTaskRecord[] {
    const now = new Date().toISOString();
    return this.#db.transaction(() => {
      const stmt = this.#db.raw.prepare('UPDATE workspace_tasks SET sort_order = ?, updated_at = ? WHERE id = ? AND project_id = ? AND node_id IS ?');
      orderedIds.forEach((id, idx) => stmt.run(idx, now, id, projectId, nodeId));
      return this.listTasks({ projectId, nodeId });
    });
  }

  /** Deletes a task and clears any `parent_task_id` references pointing to it. */
  deleteTask(taskId: string): boolean {
    return this.#db.transaction(() => {
      this.#db.raw.prepare('UPDATE workspace_tasks SET parent_task_id = NULL WHERE parent_task_id = ?').run(taskId);
      return Number(this.#db.raw.prepare('DELETE FROM workspace_tasks WHERE id = ?').run(taskId).changes ?? 0) > 0;
    });
  }

  /** Transitions all `'in_progress'` tasks for `(projectId, nodeId)` to `nextStatus` (`'pending'` or `'failed'`). */
  reconcileDanglingInProgress(projectId: string, nodeId: string | null, nextStatus: 'pending' | 'failed' = 'pending'): WorkspaceTaskRecord[] {
    const now = new Date().toISOString(), completedAt = nextStatus === 'failed' ? now : null;
    return this.#db.transaction(() => {
      const active = this.listTasks({ projectId, nodeId, status: 'in_progress' });
      if (active.length === 0) return [];
      this.#db.raw.prepare(`UPDATE workspace_tasks SET status = ?, updated_at = ?, completed_at = ? WHERE project_id = ? AND node_id IS ? AND status = 'in_progress'`)
        .run(nextStatus, now, completedAt, projectId, nodeId);
      return active.map((t) => this.getTaskById(t.id)!);
    });
  }

  /** Clones incomplete tasks from `sourceNodeId` to `targetNodeId` with fresh IDs and remapped links. */
  cloneIncompleteTasksForBranch(input: { projectId: string; sourceNodeId: string; targetNodeId: string; sourceKind?: string }): WorkspaceTaskRecord[] {
    return this.#db.transaction(() => {
      const cloned = remapClonedTasks(this.listTasks({ projectId: input.projectId, nodeId: input.sourceNodeId }), input.targetNodeId, input.sourceKind ?? 'branch_clone');
      const taskStmt = this.#db.raw.prepare(INSERT_TASK_SQL), depStmt = this.#db.raw.prepare(INSERT_DEP_SQL);
      for (const t of cloned) {
        taskStmt.run(t.id, t.projectId, t.nodeId, t.parentTaskId, t.title, t.description, t.status, t.ownerKind, t.ownerId, t.sortOrder, t.resultSummary, t.sourceKind, t.sourceId, t.createdAt, t.updatedAt, t.completedAt);
      }
      for (const t of cloned) for (const bid of t.blockedBy) depStmt.run(t.id, bid);
      return cloned;
    });
  }

  private nextSortOrder(projectId: string, nodeId: string | null): number {
    const row = this.#db.raw.prepare('SELECT COALESCE(MAX(sort_order), -1) AS max_ord FROM workspace_tasks WHERE project_id = ? AND node_id IS ?').get(projectId, nodeId) as { max_ord: number };
    return Number(row.max_ord) + 1;
  }

  private loadProjectEdges(projectId: string): Map<string, string[]> {
    const rows = this.#db.raw.prepare(`SELECT d.task_id, d.blocked_by_task_id FROM task_dependencies d INNER JOIN workspace_tasks t ON t.id = d.task_id WHERE t.project_id = ?`).all(projectId) as Array<{ task_id: string; blocked_by_task_id: string }>;
    const edges = new Map<string, string[]>();
    for (const r of rows) { const list = edges.get(r.task_id); if (list) list.push(r.blocked_by_task_id); else edges.set(r.task_id, [r.blocked_by_task_id]); }
    return edges;
  }

  private hydrateRows(rows: SqlRow[]): WorkspaceTaskRecord[] {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => String(r.id));
    const depRows = this.#db.raw.prepare(`SELECT task_id, blocked_by_task_id FROM task_dependencies WHERE task_id IN (${ids.map(() => '?').join(', ')}) ORDER BY blocked_by_task_id ASC`).all(...ids) as Array<{ task_id: string; blocked_by_task_id: string }>;
    const blockersByTask = new Map<string, string[]>(), allBlockerIds = new Set<string>(), statusById = new Map<string, TaskStatus>();
    for (const d of depRows) {
      allBlockerIds.add(d.blocked_by_task_id);
      const list = blockersByTask.get(d.task_id);
      if (list) list.push(d.blocked_by_task_id); else blockersByTask.set(d.task_id, [d.blocked_by_task_id]);
    }
    for (const r of rows) statusById.set(String(r.id), String(r.status) as TaskStatus);
    const missing = Array.from(allBlockerIds).filter((id) => !statusById.has(id));
    if (missing.length > 0) {
      const bRows = this.#db.raw.prepare(`SELECT id, status FROM workspace_tasks WHERE id IN (${missing.map(() => '?').join(', ')})`).all(...missing) as Array<{ id: string; status: string }>;
      for (const b of bRows) statusById.set(b.id, b.status as TaskStatus);
    }
    return rows.map((r) => mapTaskRow(r, blockersByTask.get(String(r.id)) ?? [], statusById));
  }
}
