/**
 * @fileoverview Persistent cross-workspace Notification store backed by `notifications`
 * table in `~/.matrix/global.db` (MX-128).
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  CreateNotificationInput,
  MatrixNotificationRecord,
  NotificationNavTarget,
  NotificationSeverity,
} from '../../ipc/notifications-contracts.ts';

const MAX_RETAINED_NOTIFICATIONS = 200;

interface NotificationRow {
  id: string;
  topic: string;
  severity: string;
  title: string;
  body: string;
  workspace_id: string | null;
  node_id: string | null;
  conversation_id: string | null;
  view: string | null;
  entity_id: string | null;
  nav_target_json: string | null;
  dedupe_key: string | null;
  read_at: string | null;
  dismissed_at: string | null;
  created_at: string;
}

function parseNavTarget(raw: string | null): NotificationNavTarget | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as NotificationNavTarget;
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function mapRow(row: NotificationRow): MatrixNotificationRecord {
  const navTarget = parseNavTarget(row.nav_target_json);
  return {
    id: row.id,
    topic: row.topic,
    severity: (row.severity as NotificationSeverity) || 'info',
    title: row.title,
    body: row.body,
    ...(row.workspace_id ? { workspaceId: row.workspace_id } : {}),
    ...(row.node_id ? { nodeId: row.node_id } : {}),
    ...(row.conversation_id ? { conversationId: row.conversation_id } : {}),
    ...(row.view ? { view: row.view } : {}),
    ...(row.entity_id ? { entityId: row.entity_id } : {}),
    ...(navTarget ? { navTarget } : {}),
    ...(row.dedupe_key ? { dedupeKey: row.dedupe_key } : {}),
    ...(row.read_at ? { readAt: row.read_at } : {}),
    ...(row.dismissed_at ? { dismissedAt: row.dismissed_at } : {}),
    createdAt: row.created_at,
  };
}

/** Manages persistent notifications with deduplication and bounded retention. */
export class NotificationStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY,
        topic TEXT NOT NULL,
        severity TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        workspace_id TEXT,
        node_id TEXT,
        conversation_id TEXT,
        view TEXT,
        entity_id TEXT,
        nav_target_json TEXT,
        dedupe_key TEXT,
        read_at TEXT,
        dismissed_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_notifications_created ON notifications(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_notifications_dedupe ON notifications(dedupe_key);
    `);
  }

  /** Inserts a notification, or updates an existing undismissed row matching `dedupeKey`. */
  create(input: CreateNotificationInput): MatrixNotificationRecord {
    const now = new Date().toISOString();
    const title = String(input.title ?? '').trim().slice(0, 180) || 'Notification';
    const body = String(input.body ?? '').trim().slice(0, 600);
    const navJson = input.navTarget ? JSON.stringify(input.navTarget) : null;
    const dedupeKey = input.dedupeKey?.trim() || null;

    if (dedupeKey) {
      const existing = this.#db.prepare(
        `SELECT * FROM notifications WHERE dedupe_key = ? AND dismissed_at IS NULL ORDER BY created_at DESC LIMIT 1`,
      ).get(dedupeKey) as NotificationRow | undefined;
      if (existing) {
        this.#db.prepare(
          `UPDATE notifications
           SET topic = ?, severity = ?, title = ?, body = ?, workspace_id = ?, node_id = ?,
               conversation_id = ?, view = ?, entity_id = ?, nav_target_json = ?, read_at = NULL, created_at = ?
           WHERE id = ?`,
        ).run(
          input.topic, input.severity, title, body,
          input.workspaceId ?? null, input.nodeId ?? null, input.conversationId ?? null,
          input.view ?? null, input.entityId ?? null, navJson, now, existing.id,
        );
        const updated = this.#db.prepare(`SELECT * FROM notifications WHERE id = ?`).get(existing.id) as NotificationRow;
        return mapRow(updated);
      }
    }

    const id = `ntf_${randomUUID().slice(0, 12)}`;
    this.#db.prepare(
      `INSERT INTO notifications (
        id, topic, severity, title, body, workspace_id, node_id, conversation_id,
        view, entity_id, nav_target_json, dedupe_key, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id, input.topic, input.severity, title, body,
      input.workspaceId ?? null, input.nodeId ?? null, input.conversationId ?? null,
      input.view ?? null, input.entityId ?? null, navJson, dedupeKey, now,
    );
    this.#prune();
    const row = this.#db.prepare(`SELECT * FROM notifications WHERE id = ?`).get(id) as NotificationRow;
    return mapRow(row);
  }

  /** Lists notifications newest-first. */
  list(opts: { unreadOnly?: boolean; limit?: number; includeDismissed?: boolean } = {}): MatrixNotificationRecord[] {
    const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 50)));
    const where: string[] = [];
    if (!opts.includeDismissed) where.push('dismissed_at IS NULL');
    if (opts.unreadOnly) where.push('read_at IS NULL');
    const sql = `SELECT * FROM notifications${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`;
    const rows = this.#db.prepare(sql).all(limit) as unknown as NotificationRow[];
    return rows.map(mapRow);
  }

  /** Returns the count of unread, undismissed notifications. */
  countUnread(): number {
    const row = this.#db.prepare(
      `SELECT COUNT(*) AS cnt FROM notifications WHERE dismissed_at IS NULL AND read_at IS NULL`,
    ).get() as { cnt: number };
    return Number(row?.cnt ?? 0);
  }

  /** Marks a single notification read. */
  markRead(id: string): boolean {
    const info = this.#db.prepare(
      `UPDATE notifications SET read_at = ? WHERE id = ? AND read_at IS NULL`,
    ).run(new Date().toISOString(), id);
    return Number(info.changes ?? 0) > 0;
  }

  /** Marks all undismissed unread notifications as read. */
  markAllRead(): number {
    const info = this.#db.prepare(
      `UPDATE notifications SET read_at = ? WHERE dismissed_at IS NULL AND read_at IS NULL`,
    ).run(new Date().toISOString());
    return Number(info.changes ?? 0);
  }

  /** Dismisses (soft-deletes) a single notification. */
  dismiss(id: string): boolean {
    const info = this.#db.prepare(
      `UPDATE notifications SET dismissed_at = ?, read_at = COALESCE(read_at, ?) WHERE id = ? AND dismissed_at IS NULL`,
    ).run(new Date().toISOString(), new Date().toISOString(), id);
    return Number(info.changes ?? 0) > 0;
  }

  /** Dismisses all undismissed notifications matching a topic + entityId (e.g. resolved approval). */
  dismissByEntity(topic: string, entityId: string): number {
    const now = new Date().toISOString();
    const info = this.#db.prepare(
      `UPDATE notifications SET dismissed_at = ?, read_at = COALESCE(read_at, ?)
       WHERE topic = ? AND entity_id = ? AND dismissed_at IS NULL`,
    ).run(now, now, topic, entityId);
    return Number(info.changes ?? 0);
  }

  /** Permanently clears all notifications. */
  clearAll(): number {
    const info = this.#db.prepare(`DELETE FROM notifications`).run();
    return Number(info.changes ?? 0);
  }

  #prune(): void {
    this.#db.prepare(
      `DELETE FROM notifications WHERE id NOT IN (
        SELECT id FROM notifications ORDER BY created_at DESC LIMIT ?
      )`,
    ).run(MAX_RETAINED_NOTIFICATIONS);
  }
}
