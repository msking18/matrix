/**
 * @fileoverview SQLite persistence (`plugins_registry` in `~/.matrix/global.db`)
 * storing pinned SHA-256 plugin digests, approved permissions, and enablement state.
 */
import type { DatabaseSync } from 'node:sqlite';
import type {
  PermissionScope,
  PluginScope,
  PluginStatus,
  PluginTier,
} from '../../../../../packages/shared-types/src/index.ts';

export interface StoredPluginState {
  key: string;
  id: string;
  scope: PluginScope;
  workspaceDir: string | null;
  installDir: string;
  installSource: string;
  version: string;
  tier: PluginTier;
  pinnedDigest: string;
  approvedPermissions: PermissionScope[];
  enabled: boolean;
  status: PluginStatus;
  errorMessage: string | null;
  installedAt: string;
  updatedAt: string;
}

const PLUGINS_DDL = `
CREATE TABLE IF NOT EXISTS plugins_registry (
  plugin_key TEXT PRIMARY KEY,
  plugin_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  workspace_dir TEXT,
  install_dir TEXT NOT NULL,
  install_source TEXT NOT NULL,
  version TEXT NOT NULL,
  tier INTEGER NOT NULL DEFAULT 1,
  pinned_digest TEXT NOT NULL,
  approved_permissions_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL',
  error_message TEXT,
  installed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);`;

/** Builds the deterministic primary key for a global or workspace plugin. */
export function makePluginKey(id: string, scope: PluginScope, workspaceDir?: string | null): string {
  if (scope === 'global') return `global:${id}`;
  const norm = (workspaceDir ?? '').toLowerCase();
  return `workspace:${norm}:${id}`;
}

function mapRow(r: Record<string, unknown>): StoredPluginState {
  let perms: PermissionScope[] = [];
  try {
    const parsed = JSON.parse(String(r.approved_permissions_json ?? '[]')) as unknown;
    if (Array.isArray(parsed)) perms = parsed.filter((v): v is PermissionScope => typeof v === 'string') as PermissionScope[];
  } catch { /* ignore */ }
  return {
    key: String(r.plugin_key),
    id: String(r.plugin_id),
    scope: r.scope === 'workspace' ? 'workspace' : 'global',
    workspaceDir: r.workspace_dir ? String(r.workspace_dir) : null,
    installDir: String(r.install_dir),
    installSource: String(r.install_source),
    version: String(r.version),
    tier: Number(r.tier) === 2 ? 2 : 1,
    pinnedDigest: String(r.pinned_digest),
    approvedPermissions: perms,
    enabled: Number(r.enabled ?? 0) !== 0,
    status: String(r.status) as PluginStatus,
    errorMessage: r.error_message ? String(r.error_message) : null,
    installedAt: String(r.installed_at),
    updatedAt: String(r.updated_at),
  };
}

/** Manages persisted plugin trust, SHA-256 digest pins, and lifecycle status in `global.db`. */
export class PluginsStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    this.#db.exec(PLUGINS_DDL);
  }

  upsert(state: Omit<StoredPluginState, 'key' | 'installedAt' | 'updatedAt'>): StoredPluginState {
    const key = makePluginKey(state.id, state.scope, state.workspaceDir);
    const now = new Date().toISOString();
    this.#db.prepare(
      `INSERT INTO plugins_registry (
         plugin_key, plugin_id, scope, workspace_dir, install_dir, install_source,
         version, tier, pinned_digest, approved_permissions_json, enabled, status,
         error_message, installed_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(plugin_key) DO UPDATE SET
         install_dir = excluded.install_dir,
         install_source = excluded.install_source,
         version = excluded.version,
         tier = excluded.tier,
         pinned_digest = excluded.pinned_digest,
         approved_permissions_json = excluded.approved_permissions_json,
         enabled = excluded.enabled,
         status = excluded.status,
         error_message = excluded.error_message,
         updated_at = excluded.updated_at`,
    ).run(
      key, state.id, state.scope, state.workspaceDir, state.installDir, state.installSource,
      state.version, state.tier, state.pinnedDigest, JSON.stringify(state.approvedPermissions),
      state.enabled ? 1 : 0, state.status, state.errorMessage, now, now,
    );
    return this.getByKey(key)!;
  }

  getByKey(key: string): StoredPluginState | null {
    const row = this.#db.prepare('SELECT * FROM plugins_registry WHERE plugin_key = ?').get(key) as Record<string, unknown> | undefined;
    return row ? mapRow(row) : null;
  }

  listAll(): StoredPluginState[] {
    const rows = this.#db.prepare('SELECT * FROM plugins_registry ORDER BY scope ASC, plugin_id ASC').all() as Array<Record<string, unknown>>;
    return rows.map(mapRow);
  }

  setStatus(key: string, enabled: boolean, status: PluginStatus, errorMessage: string | null = null): void {
    this.#db.prepare('UPDATE plugins_registry SET enabled = ?, status = ?, error_message = ?, updated_at = ? WHERE plugin_key = ?')
      .run(enabled ? 1 : 0, status, errorMessage, new Date().toISOString(), key);
  }

  deleteByKey(key: string): boolean {
    const res = this.#db.prepare('DELETE FROM plugins_registry WHERE plugin_key = ?').run(key);
    return Number(res.changes ?? 0) > 0;
  }
}
