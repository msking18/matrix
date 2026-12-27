/**
 * @fileoverview Automatic pre-upgrade `global.db` snapshots, retention pruning, and
 * staged offline restore (applied before SQLite opens to avoid Windows `EBUSY`).
 */
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const BACKUP_FILE_RE = /^global-[A-Za-z0-9._-]+\.db$/;
const PENDING_RESTORE_FILE = '.pending-restore.json';
const MAX_BACKUPS_RETAINED = 5;

/** Metadata describing a retained `global.db` backup snapshot. */
export interface GlobalDbBackupInfo {
  fileName: string;
  filePath: string;
  version: string;
  sizeBytes: number;
  createdAt: string;
}

interface PendingRestoreManifest {
  fileName: string;
  stagedAt: string;
}

function isFileBackedDb(dbPath: string): boolean {
  return Boolean(dbPath) && dbPath !== ':memory:' && !dbPath.startsWith('file:');
}

/** Resolves the backup directory colocated beside `global.db`. */
export function resolveBackupDir(dbPath: string): string {
  return join(dirname(dbPath), 'backups');
}

function formatTimestamp(now = new Date()): string {
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  const ymd = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`;
  const hms = `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  return `${ymd}-${hms}-${pad(now.getUTCMilliseconds(), 3)}`;
}

function sanitizeVersionLabel(raw: string): string {
  const cleaned = raw.trim().replace(/^v/i, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return (cleaned || 'manual').slice(0, 32);
}

function parseVersionFromFileName(fileName: string): string {
  const preRestoreMatch = fileName.match(/^global-pre-restore-/);
  if (preRestoreMatch) return 'pre-restore';
  const verMatch = fileName.match(/^global-v([A-Za-z0-9._-]+?)-\d{8}-\d{6}/);
  return verMatch ? verMatch[1] : 'unknown';
}

function readPendingManifest(backupDir: string): PendingRestoreManifest | null {
  const manifestPath = join(backupDir, PENDING_RESTORE_FILE);
  if (!existsSync(manifestPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<PendingRestoreManifest>;
    if (typeof parsed?.fileName === 'string' && BACKUP_FILE_RE.test(parsed.fileName)) {
      return { fileName: parsed.fileName, stagedAt: typeof parsed.stagedAt === 'string' ? parsed.stagedAt : '' };
    }
    return null;
  } catch {
    return null;
  }
}

function pruneBackups(backupDir: string, keep = MAX_BACKUPS_RETAINED): void {
  if (!existsSync(backupDir)) return;
  const entries = readdirSync(backupDir)
    .filter((name) => BACKUP_FILE_RE.test(name))
    .map((name) => {
      const fullPath = join(backupDir, name);
      try {
        return { name, fullPath, mtimeMs: statSync(fullPath).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter((item): item is { name: string; fullPath: string; mtimeMs: number } => Boolean(item))
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));

  for (const stale of entries.slice(keep)) {
    try {
      rmSync(stale.fullPath, { force: true });
    } catch {
      /* best-effort prune */
    }
  }
}

function assertReadableSqliteBackup(filePath: string): void {
  let probe: DatabaseSync | null = null;
  try {
    probe = new DatabaseSync(filePath, { readOnly: true });
    probe.prepare('SELECT name FROM sqlite_master LIMIT 1').get();
  } catch (err) {
    throw new Error(`Backup file is not a valid readable SQLite database: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    try { probe?.close(); } catch { /* ignore */ }
  }
}

/**
 * Applies a staged `.pending-restore.json` snapshot BEFORE `DatabaseSync(dbPath)` opens.
 * Preserves the current DB in `backups/global-pre-restore-*.db` first.
 */
export function applyPendingGlobalDbRestore(dbPath: string): { restoredFrom?: string; safetyBackupPath?: string } {
  if (!isFileBackedDb(dbPath)) return {};
  const backupDir = resolveBackupDir(dbPath);
  const manifestPath = join(backupDir, PENDING_RESTORE_FILE);
  const manifest = readPendingManifest(backupDir);
  if (!manifest) return {};

  const sourcePath = join(backupDir, manifest.fileName);
  if (!existsSync(sourcePath)) {
    try { rmSync(manifestPath, { force: true }); } catch { /* ignore */ }
    return {};
  }

  let safetyBackupPath: string | undefined;
  if (existsSync(dbPath)) {
    const safetyName = `global-pre-restore-${formatTimestamp()}.db`;
    safetyBackupPath = join(backupDir, safetyName);
    copyFileSync(dbPath, safetyBackupPath);
    try { chmodSync(safetyBackupPath, 0o600); } catch { /* ignore on win32 */ }
  }

  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${dbPath}${suffix}`;
    if (existsSync(sidecar)) {
      try { rmSync(sidecar, { force: true }); } catch { /* ignore */ }
    }
  }

  copyFileSync(sourcePath, dbPath);
  try { chmodSync(dbPath, 0o600); } catch { /* ignore on win32 */ }
  try { rmSync(manifestPath, { force: true }); } catch { /* ignore */ }
  pruneBackups(backupDir, MAX_BACKUPS_RETAINED);
  return { restoredFrom: manifest.fileName, ...(safetyBackupPath ? { safetyBackupPath } : {}) };
}

/** Creates an atomic `VACUUM INTO` snapshot of `global.db` and prunes to the latest 5 backups. */
export function createGlobalDbBackup(rawDb: DatabaseSync, dbPath: string, versionLabel: string): GlobalDbBackupInfo {
  if (!isFileBackedDb(dbPath)) {
    throw new Error('Cannot create a file backup for an in-memory global database.');
  }
  const backupDir = resolveBackupDir(dbPath);
  mkdirSync(backupDir, { recursive: true });
  const cleanLabel = sanitizeVersionLabel(versionLabel);
  const fileName = `global-v${cleanLabel}-${formatTimestamp()}.db`;
  const filePath = join(backupDir, fileName);
  const escaped = filePath.replace(/'/g, "''");
  rawDb.exec(`VACUUM INTO '${escaped}';`);
  try { chmodSync(filePath, 0o600); } catch { /* ignore on win32 */ }
  pruneBackups(backupDir, MAX_BACKUPS_RETAINED);
  const stat = statSync(filePath);
  return {
    fileName,
    filePath,
    version: cleanLabel,
    sizeBytes: stat.size,
    createdAt: stat.mtime.toISOString(),
  };
}

/**
 * Checks the persisted `db_app_version` in `user_settings` and creates a pre-upgrade
 * snapshot whenever an existing on-disk `global.db` is opened by a different app version.
 */
export function ensurePreUpgradeGlobalDbBackup(
  rawDb: DatabaseSync,
  dbPath: string,
  currentVersion: string,
  existedBeforeOpen: boolean,
): GlobalDbBackupInfo | null {
  if (!isFileBackedDb(dbPath)) return null;
  rawDb.exec('CREATE TABLE IF NOT EXISTS user_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);');
  const row = rawDb.prepare('SELECT value_json FROM user_settings WHERE key = ?').get('db_app_version') as { value_json?: string } | undefined;
  let prevVersion: string | null = null;
  if (typeof row?.value_json === 'string' && row.value_json.trim()) {
    try {
      const parsed = JSON.parse(row.value_json);
      if (typeof parsed === 'string' && parsed.trim()) prevVersion = parsed.trim();
    } catch {
      prevVersion = row.value_json.trim();
    }
  }

  let backup: GlobalDbBackupInfo | null = null;
  if (existedBeforeOpen && prevVersion !== currentVersion) {
    try {
      backup = createGlobalDbBackup(rawDb, dbPath, prevVersion || 'pre-1.0.0');
    } catch {
      backup = null;
    }
  }

  rawDb.prepare(
    `INSERT INTO user_settings (key, value_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run('db_app_version', JSON.stringify(currentVersion), new Date().toISOString());
  return backup;
}

/** Lists retained `global.db` snapshots (newest first) and any staged pending restore. */
export function listGlobalDbBackups(dbPath: string): { backups: GlobalDbBackupInfo[]; pendingRestore: string | null } {
  if (!isFileBackedDb(dbPath)) return { backups: [], pendingRestore: null };
  const backupDir = resolveBackupDir(dbPath);
  if (!existsSync(backupDir)) return { backups: [], pendingRestore: null };

  const backups = readdirSync(backupDir)
    .filter((name) => BACKUP_FILE_RE.test(name))
    .map((fileName) => {
      const filePath = join(backupDir, fileName);
      try {
        const stat = statSync(filePath);
        return {
          fileName,
          filePath,
          version: parseVersionFromFileName(fileName),
          sizeBytes: stat.size,
          createdAt: stat.mtime.toISOString(),
        };
      } catch {
        return null;
      }
    })
    .filter((item): item is GlobalDbBackupInfo => Boolean(item))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.fileName.localeCompare(a.fileName));

  const pending = readPendingManifest(backupDir);
  return { backups, pendingRestore: pending?.fileName ?? null };
}

/** Validates a backup filename and stages it to be restored on the next Matrix startup. */
export function stageGlobalDbRestore(
  dbPath: string,
  fileName: string,
): { staged: boolean; fileName: string; requiresRestart: boolean } {
  if (!isFileBackedDb(dbPath)) {
    throw new Error('Cannot stage a restore for an in-memory global database.');
  }
  const cleanName = typeof fileName === 'string' ? fileName.trim() : '';
  if (!BACKUP_FILE_RE.test(cleanName)) {
    throw new Error(`Invalid backup filename "${cleanName}".`);
  }
  const backupDir = resolveBackupDir(dbPath);
  const targetPath = join(backupDir, cleanName);
  if (!existsSync(targetPath)) {
    throw new Error(`Backup file not found: ${cleanName}`);
  }
  assertReadableSqliteBackup(targetPath);

  const manifest: PendingRestoreManifest = { fileName: cleanName, stagedAt: new Date().toISOString() };
  writeFileSync(join(backupDir, PENDING_RESTORE_FILE), JSON.stringify(manifest, null, 2), 'utf8');
  return { staged: true, fileName: cleanName, requiresRestart: true };
}

/** Cancels a pending staged `global.db` restore if present. */
export function cancelPendingGlobalDbRestore(dbPath: string): { cancelled: boolean } {
  if (!isFileBackedDb(dbPath)) return { cancelled: false };
  const manifestPath = join(resolveBackupDir(dbPath), PENDING_RESTORE_FILE);
  if (!existsSync(manifestPath)) return { cancelled: false };
  rmSync(manifestPath, { force: true });
  return { cancelled: true };
}
