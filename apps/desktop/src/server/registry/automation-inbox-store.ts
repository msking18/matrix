/**
 * @fileoverview Global SQLite persistence (`automation_schedules` & `automation_runs_inbox`
 * in `~/.matrix/global.db`) for daemon cron scheduling and the Automation Runs Inbox.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  AutomationInboxRun,
  AutomationIsolationMode,
  AutomationScheduleRecord,
  MissedRunPolicy,
} from '../../../../../packages/shared-types/src/index.ts';
import { computeNextCronRun, getLocalTimeZone } from '../automations/cron-parser.helper.ts';

const SCHEDULES_DDL = `
CREATE TABLE IF NOT EXISTS automation_schedules (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  name TEXT NOT NULL,
  cron_expr TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  enabled INTEGER NOT NULL DEFAULT 1,
  missed_run_policy TEXT NOT NULL DEFAULT 'catch_up_once',
  isolation TEXT NOT NULL DEFAULT 'read-only',
  max_budget_usd REAL NOT NULL DEFAULT 1.0,
  last_run_at TEXT,
  next_run_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS automation_runs_inbox (
  id TEXT PRIMARY KEY,
  schedule_id TEXT,
  workspace_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  workflow_name TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT NOT NULL,
  generated_task_ids_json TEXT NOT NULL DEFAULT '[]',
  cost_usd REAL NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  read_at TEXT,
  started_at TEXT NOT NULL,
  completed_at TEXT
);`;

function mapSchedule(r: Record<string, unknown>): AutomationScheduleRecord {
  return {
    id: String(r.id),
    workspaceId: String(r.workspace_id),
    workflowId: String(r.workflow_id),
    name: String(r.name),
    cronExpr: String(r.cron_expr),
    timezone: r.timezone ? String(r.timezone) : 'UTC',
    enabled: Number(r.enabled ?? 1) !== 0,
    missedRunPolicy: r.missed_run_policy === 'skip' ? 'skip' : 'catch_up_once',
    isolation: (r.isolation as AutomationIsolationMode) ?? 'read-only',
    maxBudgetUsd: Number(r.max_budget_usd ?? 1.0),
    lastRunAt: r.last_run_at ? String(r.last_run_at) : null,
    nextRunAt: String(r.next_run_at),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function mapInboxRun(r: Record<string, unknown>): AutomationInboxRun {
  let taskIds: string[] = [];
  try { taskIds = JSON.parse(String(r.generated_task_ids_json ?? '[]')) as string[]; } catch { /* ignore */ }
  return {
    id: String(r.id),
    scheduleId: r.schedule_id ? String(r.schedule_id) : null,
    workspaceId: String(r.workspace_id),
    workflowId: String(r.workflow_id),
    workflowName: String(r.workflow_name),
    status: String(r.status) as AutomationInboxRun['status'],
    summary: String(r.summary),
    generatedTaskIds: Array.isArray(taskIds) ? taskIds : [],
    costUsd: Number(r.cost_usd ?? 0),
    totalTokens: Number(r.total_tokens ?? 0),
    durationMs: Number(r.duration_ms ?? 0),
    readAt: r.read_at ? String(r.read_at) : null,
    startedAt: String(r.started_at),
    completedAt: r.completed_at ? String(r.completed_at) : null,
  };
}

/** Manages cron schedules and the cross-workspace Automation Runs Inbox in `global.db`. */
export class AutomationInboxStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    this.#db.exec(SCHEDULES_DDL);
    try { this.#db.exec("ALTER TABLE automation_schedules ADD COLUMN timezone TEXT NOT NULL DEFAULT 'UTC'"); } catch { /* already exists */ }
  }

  upsertSchedule(input: {
    id?: string; workspaceId: string; workflowId: string; name: string; cronExpr: string; timezone?: string;
    enabled?: boolean; missedRunPolicy?: MissedRunPolicy; isolation?: AutomationIsolationMode; maxBudgetUsd?: number;
  }): AutomationScheduleRecord {
    const id = input.id?.trim() || `sched-${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const timezone = input.timezone?.trim() || getLocalTimeZone();
    const nextRunAt = computeNextCronRun(input.cronExpr, new Date(), timezone).toISOString();
    this.#db.prepare(
      `INSERT INTO automation_schedules (
         id, workspace_id, workflow_id, name, cron_expr, timezone, enabled, missed_run_policy, isolation, max_budget_usd, next_run_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name, cron_expr = excluded.cron_expr, timezone = excluded.timezone, enabled = excluded.enabled,
         missed_run_policy = excluded.missed_run_policy, isolation = excluded.isolation,
         max_budget_usd = excluded.max_budget_usd, next_run_at = excluded.next_run_at, updated_at = excluded.updated_at`,
    ).run(
      id, input.workspaceId, input.workflowId, input.name.trim(), input.cronExpr.trim(), timezone,
      input.enabled === false ? 0 : 1, input.missedRunPolicy ?? 'catch_up_once',
      input.isolation ?? 'read-only', input.maxBudgetUsd ?? 1.0, nextRunAt, now, now,
    );
    return mapSchedule(this.#db.prepare('SELECT * FROM automation_schedules WHERE id = ?').get(id) as Record<string, unknown>);
  }

  listSchedules(workspaceId?: string): AutomationScheduleRecord[] {
    const rows = workspaceId
      ? (this.#db.prepare("SELECT * FROM automation_schedules WHERE workspace_id = ? OR workspace_id = 'global' ORDER BY created_at DESC").all(workspaceId) as Array<Record<string, unknown>>)
      : (this.#db.prepare('SELECT * FROM automation_schedules ORDER BY created_at DESC').all() as Array<Record<string, unknown>>);
    return rows.map(mapSchedule);
  }

  hasEnabledSchedules(): boolean {
    const row = this.#db.prepare('SELECT 1 AS ok FROM automation_schedules WHERE enabled = 1 LIMIT 1').get() as { ok?: number } | undefined;
    return Boolean(row?.ok);
  }

  listDueSchedules(nowIso: string): AutomationScheduleRecord[] {
    const rows = this.#db
      .prepare('SELECT * FROM automation_schedules WHERE enabled = 1 AND next_run_at <= ? ORDER BY next_run_at ASC')
      .all(nowIso) as Array<Record<string, unknown>>;
    return rows.map(mapSchedule);
  }

  advanceSchedule(id: string, lastRunAt: string | null, nextRunAt: string): void {
    this.#db
      .prepare('UPDATE automation_schedules SET last_run_at = COALESCE(?, last_run_at), next_run_at = ?, updated_at = ? WHERE id = ?')
      .run(lastRunAt, nextRunAt, new Date().toISOString(), id);
  }

  deleteSchedule(id: string): boolean {
    return Number(this.#db.prepare('DELETE FROM automation_schedules WHERE id = ?').run(id).changes ?? 0) > 0;
  }

  recordRun(run: Omit<AutomationInboxRun, 'id' | 'readAt'>): AutomationInboxRun {
    const id = `arun-${randomUUID().slice(0, 12)}`;
    this.#db.prepare(
      `INSERT INTO automation_runs_inbox (
         id, schedule_id, workspace_id, workflow_id, workflow_name, status, summary,
         generated_task_ids_json, cost_usd, total_tokens, duration_ms, started_at, completed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id, run.scheduleId, run.workspaceId, run.workflowId, run.workflowName, run.status, run.summary,
      JSON.stringify(run.generatedTaskIds), run.costUsd, run.totalTokens, run.durationMs, run.startedAt, run.completedAt,
    );
    return mapInboxRun(this.#db.prepare('SELECT * FROM automation_runs_inbox WHERE id = ?').get(id) as Record<string, unknown>);
  }

  listInbox(opts: { workspaceId?: string; unreadOnly?: boolean; limit?: number } = {}): AutomationInboxRun[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (opts.workspaceId) { clauses.push('workspace_id = ?'); params.push(opts.workspaceId); }
    if (opts.unreadOnly) clauses.push('read_at IS NULL');
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
    const rows = this.#db
      .prepare(`SELECT * FROM automation_runs_inbox ${where} ORDER BY started_at DESC LIMIT ?`)
      .all(...params, limit) as Array<Record<string, unknown>>;
    return rows.map(mapInboxRun);
  }

  getRun(runId: string): AutomationInboxRun | null {
    const row = this.#db.prepare('SELECT * FROM automation_runs_inbox WHERE id = ?').get(runId) as Record<string, unknown> | undefined;
    return row ? mapInboxRun(row) : null;
  }

  markInboxRead(runId: string): boolean {
    const res = this.#db
      .prepare('UPDATE automation_runs_inbox SET read_at = COALESCE(read_at, ?) WHERE id = ?')
      .run(new Date().toISOString(), runId);
    return Number(res.changes ?? 0) > 0;
  }
}
