/**
 * @fileoverview Global Matrix registry SQLite service (`~/.matrix/global.db`) managing
 * cross-workspace project history, archival state, and the global {@link QuickChatStore} (ADR D14).
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MATRIX_VERSION } from '../../../../../packages/shared-types/src/index.ts';
import type { WorkspaceRegistryItem } from '../../ipc/harness-contracts.ts';
import { applyPendingGlobalDbRestore, ensurePreUpgradeGlobalDbBackup } from './db-migration-backup.helper.ts';
import {
  ensureWorkspaceRegistrySchema,
  findWorkspaceDir,
  mapWorkspaceRow,
  type SqlRow,
} from './global-registry-schema.helper.ts';
import { GlobalSettingsStore } from './global-settings-store.ts';
import { ApiTokensStore } from './api-tokens-store.ts';
import { AutomationInboxStore } from './automation-inbox-store.ts';
import { NotificationStore } from './notifications-store.ts';
import { PluginsStore } from './plugins-store.ts';
import { WebhooksStore } from './webhooks-store.ts';
import { createGlobalVaultStore, type GlobalVaultStore } from './global-vault-store.ts';
import { QuickChatStore } from './quick-chat-store.ts';
import { resolveQuickChatTempRoot } from '../turns/guards/quick-chat-workspace.helper.ts';

/** Configuration options for {@link GlobalRegistryService}. */
export interface GlobalRegistryOptions {
  globalDbPath?: string;
  masterPassphrase?: string;
}

function resolveGlobalDbPath(explicitPath?: string): string {
  const candidate = explicitPath?.trim() || process.env.MATRIX_GLOBAL_DB_PATH?.trim() || join(homedir(), '.matrix', 'global.db');
  if (candidate === ':memory:' || candidate.startsWith('file:')) return candidate;
  return resolve(candidate);
}

/** Manages the machine-wide `~/.matrix/global.db` workspace registry and quick chats. */
export class GlobalRegistryService {
  readonly #dbPath: string;
  readonly #db: DatabaseSync;
  readonly #quickChats: QuickChatStore;
  readonly #settings: GlobalSettingsStore;
  readonly apiTokens: ApiTokensStore;
  readonly automationInbox: AutomationInboxStore;
  readonly notifications: NotificationStore;
  readonly plugins: PluginsStore;
  readonly webhooks: WebhooksStore;
  readonly vault: GlobalVaultStore;

  constructor(options: GlobalRegistryOptions = {}) {
    this.#dbPath = resolveGlobalDbPath(options.globalDbPath);
    const isMemory = this.#dbPath === ':memory:' || this.#dbPath.startsWith('file::memory:');
    const isFileUri = this.#dbPath.startsWith('file:');
    if (!isMemory && !isFileUri) {
      mkdirSync(dirname(this.#dbPath), { recursive: true });
      applyPendingGlobalDbRestore(this.#dbPath);
    }
    const existedBeforeOpen = !isMemory && !isFileUri && existsSync(this.#dbPath);

    this.#db = new DatabaseSync(this.#dbPath);
    this.#db.exec('PRAGMA busy_timeout = 5000;');
    if (!isMemory) this.#db.exec('PRAGMA journal_mode = WAL;');
    this.#db.exec('PRAGMA foreign_keys = ON;');
    ensureWorkspaceRegistrySchema(this.#db);
    this.#quickChats = new QuickChatStore(this.#db, resolveQuickChatTempRoot(this.#dbPath));
    this.#settings = new GlobalSettingsStore(this.#db);
    ensurePreUpgradeGlobalDbBackup(this.#db, this.#dbPath, MATRIX_VERSION, existedBeforeOpen);
    this.apiTokens = new ApiTokensStore(this.#db);
    this.automationInbox = new AutomationInboxStore(this.#db);
    this.notifications = new NotificationStore(this.#db);
    this.plugins = new PluginsStore(this.#db);
    this.vault = createGlobalVaultStore(this.#db, { masterPassphrase: options.masterPassphrase, dbPath: this.#dbPath });
    this.webhooks = new WebhooksStore(this.#db, this.vault.enclave);
  }

  /** Resolved path (or `:memory:` URI) of the backing global SQLite database. */
  get dbPath(): string {
    return this.#dbPath;
  }

  /** Global quick chat conversation and transcript repository backed by `global.db`. */
  get quickChats(): QuickChatStore {
    return this.#quickChats;
  }

  /** Global user preferences store backed by `user_settings` in `global.db`. */
  get settings(): GlobalSettingsStore {
    return this.#settings;
  }

  /** Exposes global SQLite handle for controlled usage-ledger recomputation. */
  get rawDb(): DatabaseSync {
    return this.#db;
  }

  /** Inserts or updates a workspace entry upon open/switch and clears any prior archive state. */
  syncWorkspaceOpened(dir: string, name?: string, vcsKind = 'git'): WorkspaceRegistryItem {
    if (typeof dir !== 'string' || !dir.trim()) throw new Error('Workspace directory path must be non-empty');
    const resolved = resolve(dir.trim());
    const existing = findWorkspaceDir(this.#db, resolved);
    const targetDir = existing ?? resolved;
    const workspaceName = name?.trim() || basename(targetDir) || targetDir;
    const now = new Date().toISOString();
    const resolvedVcs = vcsKind?.trim() || 'git';

    this.#db.prepare(
      `INSERT INTO workspace_registry (workspace_dir, workspace_name, vcs_kind, last_opened_at, archived_at, workspace_id)
       VALUES (?, ?, ?, ?, NULL, ?)
       ON CONFLICT(workspace_dir) DO UPDATE SET
         workspace_name = excluded.workspace_name,
         vcs_kind = excluded.vcs_kind,
         last_opened_at = excluded.last_opened_at,
         archived_at = NULL,
         workspace_id = COALESCE(workspace_registry.workspace_id, excluded.workspace_id)`,
    ).run(targetDir, workspaceName, resolvedVcs, now, randomUUID());

    const row = this.#db.prepare('SELECT * FROM workspace_registry WHERE workspace_dir = ?').get(targetDir) as SqlRow;
    return mapWorkspaceRow(row);
  }

  /** Looks up a registered workspace by its stable `workspaceId` UUID. */
  getWorkspaceById(workspaceId: string): WorkspaceRegistryItem | null {
    if (typeof workspaceId !== 'string' || !workspaceId.trim()) return null;
    const row = this.#db.prepare('SELECT * FROM workspace_registry WHERE workspace_id = ?').get(workspaceId.trim()) as SqlRow | undefined;
    return row ? mapWorkspaceRow(row) : null;
  }

  /** Resolves the stable `workspaceId` UUID for a registered workspace directory path. */
  resolveWorkspaceId(dir: string): string | null {
    if (typeof dir !== 'string' || !dir.trim()) return null;
    const existingDir = findWorkspaceDir(this.#db, resolve(dir.trim()));
    if (!existingDir) return null;
    const row = this.#db.prepare('SELECT workspace_id FROM workspace_registry WHERE workspace_dir = ?').get(existingDir) as SqlRow | undefined;
    return row?.workspace_id ? String(row.workspace_id) : null;
  }

  /** Lists active and optionally archived workspaces ordered by most recently opened. */
  listWorkspaces(includeArchived = true): { active: WorkspaceRegistryItem[]; archived: WorkspaceRegistryItem[] } {
    const rows = (
      this.#db.prepare('SELECT * FROM workspace_registry ORDER BY last_opened_at DESC, workspace_dir ASC').all() as SqlRow[]
    ).map(mapWorkspaceRow);
    return {
      active: rows.filter((item) => item.archivedAt === null),
      archived: includeArchived ? rows.filter((item) => item.archivedAt !== null) : [],
    };
  }

  /** Archives or restores a registered workspace in the Launchpad global registry. */
  setWorkspaceArchived(workspaceDir: string, archived: boolean): { workspaceDir: string; archivedAt: string | null } {
    if (typeof workspaceDir !== 'string' || !workspaceDir.trim()) throw new Error('Workspace directory path must be non-empty');
    const resolved = resolve(workspaceDir.trim());
    const existingDir = findWorkspaceDir(this.#db, resolved);
    if (!existingDir) throw new Error(`Workspace is not registered: ${resolved}`);

    const archivedAt = archived ? new Date().toISOString() : null;
    this.#db.prepare('UPDATE workspace_registry SET archived_at = ? WHERE workspace_dir = ?').run(archivedAt, existingDir);
    return { workspaceDir: existingDir, archivedAt };
  }

  /**
   * Unlinks a project from the Matrix workspace registry (never deletes the user's source directory).
   * When `deleteWorktrees` is `true`, safely cleans Matrix-managed worktrees under `.matrix/worktrees`.
   */
  removeWorkspace(workspaceDir: string, options?: { deleteWorktrees?: boolean }): { workspaceDir: string; removed: boolean; removedWorktrees: number } {
    if (typeof workspaceDir !== 'string' || !workspaceDir.trim()) throw new Error('Workspace directory path must be non-empty');
    const resolved = resolve(workspaceDir.trim());
    const existingDir = findWorkspaceDir(this.#db, resolved) ?? resolved;
    const res = this.#db.prepare('DELETE FROM workspace_registry WHERE workspace_dir = ?').run(existingDir);
    let removedWorktrees = 0;
    if (options?.deleteWorktrees) {
      const wtRoot = join(existingDir, '.matrix', 'worktrees');
      if (existsSync(wtRoot)) {
        try {
          for (const entry of readdirSync(wtRoot, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            const wtPath = join(wtRoot, entry.name);
            try { execFileSync('git', ['worktree', 'remove', '--force', wtPath], { cwd: existingDir, timeout: 4000, stdio: 'ignore', windowsHide: true }); } catch { /* fallback to rmSync */ }
            if (existsSync(wtPath)) rmSync(wtPath, { recursive: true, force: true });
            removedWorktrees += 1;
          }
          rmSync(wtRoot, { recursive: true, force: true });
        } catch { /* best-effort worktree cleanup */ }
      }
    }
    return { workspaceDir: existingDir, removed: Number(res.changes ?? 0) > 0, removedWorktrees };
  }

  /** Closes the underlying global SQLite database connection. */
  close(): void {
    try {
      this.vault.destroy();
    } finally {
      this.#db.close();
    }
  }
}
