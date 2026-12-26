/**
 * @fileoverview Global SQLite checklist-only task store (`quick_chat_tasks` in `~/.matrix/global.db`)
 * wired onto `QuickChatStore` with `ON DELETE CASCADE` to `quick_chat_conversations`.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { migrateSingleLegacyTable } from './quick-chat-store-sql.helper.ts';

export type QuickChatTaskStatus = 'pending' | 'in_progress' | 'blocked' | 'completed' | 'skipped' | 'failed';
type SqlRow = Record<string, unknown>;
type SqlVal = string | number | null;
const TERMINAL_STATUSES = new Set<QuickChatTaskStatus>(['completed', 'skipped', 'failed']);

/** Persisted checklist item belonging to a global quick chat conversation. */
export interface QuickChatTaskRecord {
  id: string;
  conversationId: string;
  title: string;
  description: string;
  status: QuickChatTaskStatus;
  sortOrder: number;
  resultSummary: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

/** Input item for `setTasks` or `create` on a quick chat conversation. */
export interface QuickChatTaskItemInput {
  id?: string;
  title: string;
  description?: string;
  status?: QuickChatTaskStatus;
  sortOrder?: number;
  resultSummary?: string | null;
}

/** Partial patch fields accepted by `QuickChatTasksStore.update`. */
export interface QuickChatTaskPatchInput {
  title?: string;
  description?: string;
  status?: QuickChatTaskStatus;
  sortOrder?: number;
  resultSummary?: string | null;
}

const QUICK_CHAT_TASKS_DDL = `
CREATE TABLE IF NOT EXISTS quick_chat_tasks (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES quick_chat_conversations(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  sort_order INTEGER NOT NULL DEFAULT 0,
  result_summary TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_quick_chat_tasks_conv
  ON quick_chat_tasks(conversation_id, sort_order, created_at);`;

function mapQuickChatTask(r: SqlRow): QuickChatTaskRecord {
  return {
    id: String(r.id),
    conversationId: String(r.conversation_id),
    title: String(r.title),
    description: String(r.description ?? ''),
    status: String(r.status) as QuickChatTaskStatus,
    sortOrder: Number(r.sort_order ?? 0),
    resultSummary: r.result_summary != null ? String(r.result_summary) : null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
    completedAt: r.completed_at != null ? String(r.completed_at) : null,
  };
}

/** Checklist-only task persistence store for global quick chats. */
export class QuickChatTasksStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    this.#db.exec('PRAGMA foreign_keys = ON;');
    // DEV_COMPAT(MX-141): remove legacy impromptu_tasks migration before v1.0.0 release
    migrateSingleLegacyTable(this.#db, 'impromptu_tasks', 'quick_chat_tasks', ['idx_impromptu_tasks_conv']);
    this.#db.exec(QUICK_CHAT_TASKS_DDL);
  }

  /** Lists checklist tasks for `conversationId` ordered by `sort_order ASC, created_at ASC`. */
  list(conversationId: string): QuickChatTaskRecord[] {
    const rows = this.#db.prepare(
      'SELECT * FROM quick_chat_tasks WHERE conversation_id = ? ORDER BY sort_order ASC, created_at ASC, id ASC',
    ).all(conversationId) as SqlRow[];
    return rows.map(mapQuickChatTask);
  }

  /** Alias for {@link list}. */
  listForConversation(conversationId: string): QuickChatTaskRecord[] {
    return this.list(conversationId);
  }

  /** Fetches a single quick chat task by ID, or `null` if missing. */
  get(taskId: string): QuickChatTaskRecord | null {
    const row = this.#db.prepare('SELECT * FROM quick_chat_tasks WHERE id = ?').get(taskId) as SqlRow | undefined;
    return row ? mapQuickChatTask(row) : null;
  }

  /** Atomically replaces all checklist tasks for `conversationId`. */
  setTasks(conversationId: string, items: QuickChatTaskItemInput[]): QuickChatTaskRecord[] {
    const now = new Date().toISOString();
    return this.runInTx(() => {
      this.#db.prepare('DELETE FROM quick_chat_tasks WHERE conversation_id = ?').run(conversationId);
      const taken = new Set((this.#db.prepare('SELECT id FROM quick_chat_tasks').all() as Array<{ id: string }>).map((r) => String(r.id)));
      const scopePrefix = conversationId.replace(/^(?:qc-|imp-|conv-|chat-)/i, '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 8) || 'chat';
      const resolveId = (rawId: string | undefined): string => {
        const raw = rawId?.trim() || '';
        if (!raw) { const u = randomUUID(); taken.add(u); return u; }
        let cand = raw;
        if (taken.has(cand)) {
          cand = `${scopePrefix}:${raw}`;
          for (let n = 2; taken.has(cand); n += 1) cand = `${scopePrefix}:${raw}-${n}`;
        }
        taken.add(cand);
        return cand;
      };
      const stmt = this.#db.prepare(
        'INSERT INTO quick_chat_tasks (id, conversation_id, title, description, status, sort_order, result_summary, created_at, updated_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      items.forEach((item, idx) => {
        const status: QuickChatTaskStatus = item.status ?? 'pending';
        const completedAt = TERMINAL_STATUSES.has(status) ? now : null;
        stmt.run(
          resolveId(item.id), conversationId, item.title.trim(), item.description ?? '',
          status, item.sortOrder ?? idx, item.resultSummary ?? null, now, now, completedAt,
        );
      });
      return this.list(conversationId);
    });
  }

  /** Appends a single checklist task to `conversationId`. */
  create(conversationId: string, item: QuickChatTaskItemInput): QuickChatTaskRecord {
    const id = item.id?.trim() || randomUUID(), now = new Date().toISOString();
    const status: QuickChatTaskStatus = item.status ?? 'pending';
    const maxRow = this.#db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS max_ord FROM quick_chat_tasks WHERE conversation_id = ?').get(conversationId) as { max_ord: number };
    const sortOrder = item.sortOrder ?? (Number(maxRow.max_ord) + 1);
    const completedAt = TERMINAL_STATUSES.has(status) ? now : null;
    this.#db.prepare(
      'INSERT INTO quick_chat_tasks (id, conversation_id, title, description, status, sort_order, result_summary, created_at, updated_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id, conversationId, item.title.trim(), item.description ?? '', status, sortOrder, item.resultSummary ?? null, now, now, completedAt);
    return this.get(id)!;
  }

  /** Updates fields on an existing quick chat checklist task. */
  update(taskId: string, patch: QuickChatTaskPatchInput): QuickChatTaskRecord {
    const cur = this.get(taskId);
    if (!cur) throw new Error(`Unknown quick chat task "${taskId}"`);
    const now = new Date().toISOString(), nextStatus = patch.status ?? cur.status;
    const completedAt = TERMINAL_STATUSES.has(nextStatus) ? (cur.completedAt ?? now) : null;
    const sets: string[] = ['updated_at = ?', 'completed_at = ?'], params: SqlVal[] = [now, completedAt];
    if (patch.title !== undefined) { sets.push('title = ?'); params.push(patch.title.trim()); }
    if (patch.description !== undefined) { sets.push('description = ?'); params.push(patch.description); }
    if (patch.status !== undefined) { sets.push('status = ?'); params.push(patch.status); }
    if (patch.sortOrder !== undefined) { sets.push('sort_order = ?'); params.push(patch.sortOrder); }
    if (patch.resultSummary !== undefined) { sets.push('result_summary = ?'); params.push(patch.resultSummary); }
    params.push(taskId);
    this.#db.prepare(`UPDATE quick_chat_tasks SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    return this.get(taskId)!;
  }

  /** Updates `sort_order` for checklist tasks in `conversationId`. */
  reorder(conversationId: string, orderedIds: string[]): QuickChatTaskRecord[] {
    const now = new Date().toISOString();
    return this.runInTx(() => {
      const stmt = this.#db.prepare('UPDATE quick_chat_tasks SET sort_order = ?, updated_at = ? WHERE id = ? AND conversation_id = ?');
      orderedIds.forEach((id, idx) => { stmt.run(idx, now, id, conversationId); });
      return this.list(conversationId);
    });
  }

  /** Deletes a single quick chat checklist task by ID. */
  delete(taskId: string): boolean {
    return Number(this.#db.prepare('DELETE FROM quick_chat_tasks WHERE id = ?').run(taskId).changes ?? 0) > 0;
  }

  /** Transitions all `'in_progress'` tasks for `conversationId` to `nextStatus` (`'pending'` or `'failed'`). */
  reconcileDanglingInProgress(conversationId: string, nextStatus: 'pending' | 'failed' = 'pending'): QuickChatTaskRecord[] {
    const now = new Date().toISOString(), completedAt = nextStatus === 'failed' ? now : null;
    return this.runInTx(() => {
      const active = this.list(conversationId).filter((t) => t.status === 'in_progress');
      if (active.length === 0) return [];
      this.#db.prepare(`UPDATE quick_chat_tasks SET status = ?, updated_at = ?, completed_at = ? WHERE conversation_id = ? AND status = 'in_progress'`)
        .run(nextStatus, now, completedAt, conversationId);
      return active.map((t) => this.get(t.id)!);
    });
  }

  private runInTx<T>(fn: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE;');
    try { const res = fn(); this.#db.exec('COMMIT;'); return res; }
    catch (err) { try { this.#db.exec('ROLLBACK;'); } catch { /* ignore */ } throw err; }
  }
}
