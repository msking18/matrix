/**
 * @fileoverview Schema migration, row mapping, and case-insensitive path lookup helpers
 * for `workspace_registry` in `~/.matrix/global.db`.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkspaceRegistryItem } from '../../ipc/harness-contracts.ts';

export type SqlRow = Record<string, unknown>;

export const REGISTRY_DDL = `
CREATE TABLE IF NOT EXISTS workspace_registry (
  workspace_dir TEXT PRIMARY KEY,
  workspace_name TEXT NOT NULL,
  vcs_kind TEXT DEFAULT 'git',
  last_opened_at TEXT NOT NULL,
  archived_at TEXT,
  workspace_id TEXT
);`;

/** Initializes `workspace_registry`, migrates `workspace_id`, and backfills UUIDs idempotently. */
export function ensureWorkspaceRegistrySchema(db: DatabaseSync): void {
  db.exec(REGISTRY_DDL);
  const columns = db.prepare('PRAGMA table_info(workspace_registry)').all() as Array<{ name: string }>;
  if (!columns.some((col) => col.name === 'workspace_id')) {
    db.exec('ALTER TABLE workspace_registry ADD COLUMN workspace_id TEXT;');
  }
  const missing = db
    .prepare("SELECT workspace_dir FROM workspace_registry WHERE workspace_id IS NULL OR TRIM(workspace_id) = ''")
    .all() as Array<{ workspace_dir: string }>;
  if (missing.length > 0) {
    const update = db.prepare('UPDATE workspace_registry SET workspace_id = ? WHERE workspace_dir = ?');
    for (const row of missing) {
      update.run(randomUUID(), row.workspace_dir);
    }
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_registry_id ON workspace_registry(workspace_id);');
}

/** Maps a SQLite `workspace_registry` row into {@link WorkspaceRegistryItem}. */
export function mapWorkspaceRow(row: SqlRow): WorkspaceRegistryItem {
  return {
    workspaceId: String(row.workspace_id ?? ''),
    workspaceDir: String(row.workspace_dir),
    workspaceName: String(row.workspace_name),
    vcsKind: String(row.vcs_kind ?? 'git'),
    lastOpenedAt: String(row.last_opened_at),
    archivedAt: (row.archived_at as string | null) ?? null,
  };
}

/** Finds an existing registered `workspace_dir`, matching case-insensitively on Windows. */
export function findWorkspaceDir(db: DatabaseSync, resolvedDir: string): string | null {
  const exact = db.prepare('SELECT workspace_dir FROM workspace_registry WHERE workspace_dir = ?').get(resolvedDir) as
    | { workspace_dir: string }
    | undefined;
  if (exact) return exact.workspace_dir;
  if (process.platform === 'win32') {
    const ci = db
      .prepare('SELECT workspace_dir FROM workspace_registry WHERE LOWER(workspace_dir) = LOWER(?)')
      .get(resolvedDir) as { workspace_dir: string } | undefined;
    if (ci) return ci.workspace_dir;
  }
  return null;
}
