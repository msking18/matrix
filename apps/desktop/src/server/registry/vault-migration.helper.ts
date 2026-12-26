/**
 * @fileoverview Transactional v1-to-v2 vault key migration helper (`vault_meta`),
 * pre-migration `VACUUM INTO` backup, format-aware 4-table re-encryption, and
 * legacy workspace blob re-sealing.
 */

import { chmodSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { VaultEnclave, type OsKeychainBackend } from '../../../../../packages/security-vault/src/index.ts';
import type { MatrixDatabase } from '../../../../../packages/storage/src/index.ts';

const VAULT_META_DDL = `
CREATE TABLE IF NOT EXISTS vault_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);`;

/** Outcome of checking or running the v1-to-v2 vault master key migration. */
export interface VaultMigrationReport {
  status: 'already-v2' | 'initialized-v2' | 'migrated-v2' | 'migrated-v2-partial' | 'skipped-env-override';
  migratedCount: number;
  alreadyV2Count: number;
  unmigratedRows: Array<{ table: string; rowId: string }>;
  backupPath?: string;
}

interface EncryptedTableSpec {
  table: string;
  idCol: string;
  secretCol: string;
  encoding: 'blob' | 'base64-text';
}

const ENCRYPTED_TABLES: readonly EncryptedTableSpec[] = [
  { table: 'api_keys', idCol: 'id', secretCol: 'encrypted_key', encoding: 'blob' },
  { table: 'vault_secrets', idCol: 'key_name', secretCol: 'encrypted_value', encoding: 'blob' },
  { table: 'mcp_oauth_tokens', idCol: 'token_key', secretCol: 'encrypted_tokens', encoding: 'blob' },
  { table: 'webhooks', idCol: 'id', secretCol: 'encrypted_secret', encoding: 'base64-text' },
];

/** Ensures the `vault_meta` key-value table exists in `global.db`. */
export function ensureVaultMetaTable(rawDb: DatabaseSync): void {
  rawDb.exec(VAULT_META_DDL);
}

/** Reads a metadata value from `vault_meta`, returning `null` if absent. */
export function readVaultMeta(rawDb: DatabaseSync, key: string): string | null {
  try {
    const row = rawDb.prepare('SELECT value FROM vault_meta WHERE key = ?').get(key) as { value?: string } | undefined;
    return typeof row?.value === 'string' ? row.value : null;
  } catch {
    return null;
  }
}

/** Upserts a metadata value inside `vault_meta`. */
export function writeVaultMeta(rawDb: DatabaseSync, key: string, value: string): void {
  const now = new Date().toISOString();
  rawDb.prepare(`
    INSERT INTO vault_meta (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, value, now);
}

function existingTableSet(rawDb: DatabaseSync): Set<string> {
  const rows = rawDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function decodeRowSecret(raw: unknown, encoding: EncryptedTableSpec['encoding']): Uint8Array | null {
  if (raw == null) return null;
  if (encoding === 'base64-text') {
    const text = String(raw).trim();
    if (!text) return null;
    return Buffer.from(text, 'base64');
  }
  if (raw instanceof Uint8Array) return raw.byteLength > 0 ? raw : null;
  if (ArrayBuffer.isView(raw)) {
    const view = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    return view.byteLength > 0 ? view : null;
  }
  return null;
}

function countEncryptedRows(rawDb: DatabaseSync, tables: Set<string>): number {
  let total = 0;
  for (const spec of ENCRYPTED_TABLES) {
    if (!tables.has(spec.table)) continue;
    const row = rawDb.prepare(`SELECT COUNT(*) AS c FROM ${spec.table} WHERE ${spec.secretCol} IS NOT NULL`).get() as { c?: number } | undefined;
    total += Number(row?.c ?? 0);
  }
  return total;
}

function createPreMigrationBackup(rawDb: DatabaseSync, dbPath?: string): string | undefined {
  if (!dbPath || dbPath === ':memory:' || dbPath.startsWith('file:') || !existsSync(dbPath)) return undefined;
  let backupPath = join(dirname(dbPath), 'global-pre-vault-v2.db');
  if (existsSync(backupPath)) {
    backupPath = join(dirname(dbPath), `global-pre-vault-v2.${Date.now()}.db`);
  }
  const escaped = backupPath.replace(/'/g, "''");
  rawDb.exec(`VACUUM INTO '${escaped}';`);
  try { chmodSync(backupPath, 0o600); } catch { /* ignore on win32 */ }
  return backupPath;
}

/**
 * Migrates encrypted rows in `api_keys`, `vault_secrets`, `mcp_oauth_tokens`, and
 * `webhooks` from legacy deterministic machine-entropy keys to the v2 OS Keychain enclave.
 */
export function migrateVaultToKeyVersion2(opts: {
  vaultDb: MatrixDatabase;
  dbPath?: string;
  newEnclave: VaultEnclave;
  backend: OsKeychainBackend;
  isEnvOverride: boolean;
}): VaultMigrationReport {
  if (opts.isEnvOverride) {
    return { status: 'skipped-env-override', migratedCount: 0, alreadyV2Count: 0, unmigratedRows: [] };
  }
  const rawDb = opts.vaultDb.raw;
  ensureVaultMetaTable(rawDb);
  if (readVaultMeta(rawDb, 'vault_key_version') === '2') {
    return { status: 'already-v2', migratedCount: 0, alreadyV2Count: 0, unmigratedRows: [] };
  }

  const tables = existingTableSet(rawDb);
  const totalRows = countEncryptedRows(rawDb, tables);
  if (totalRows === 0) {
    opts.vaultDb.transaction(() => {
      writeVaultMeta(rawDb, 'vault_key_version', '2');
      writeVaultMeta(rawDb, 'vault_key_backend', opts.backend);
    });
    return { status: 'initialized-v2', migratedCount: 0, alreadyV2Count: 0, unmigratedRows: [] };
  }

  const backupPath = createPreMigrationBackup(rawDb, opts.dbPath);
  const legacyEnclave = VaultEnclave.createLegacyMachineEnclave();
  let migratedCount = 0;
  let alreadyV2Count = 0;
  const unmigratedRows: Array<{ table: string; rowId: string }> = [];

  try {
    opts.vaultDb.transaction(() => {
      for (const spec of ENCRYPTED_TABLES) {
        if (!tables.has(spec.table)) continue;
        const rows = rawDb.prepare(`SELECT ${spec.idCol} AS id, ${spec.secretCol} AS secret FROM ${spec.table}`).all() as Array<{ id: unknown; secret: unknown }>;
        const updateStmt = rawDb.prepare(`UPDATE ${spec.table} SET ${spec.secretCol} = ? WHERE ${spec.idCol} = ?`);
        for (const row of rows) {
          const blob = decodeRowSecret(row.secret, spec.encoding);
          if (!blob) continue;
          const rowId = String(row.id);
          if (opts.newEnclave.canDecryptSync(blob)) {
            alreadyV2Count += 1;
            continue;
          }
          try {
            const reencrypted = legacyEnclave.withEphemeralSecretSync(blob, (plainBuf) =>
              opts.newEnclave.encryptSecretBuffer(plainBuf),
            );
            const persisted: SQLInputValue = spec.encoding === 'base64-text'
              ? Buffer.from(reencrypted).toString('base64')
              : reencrypted;
            updateStmt.run(persisted, row.id as SQLInputValue);
            migratedCount += 1;
          } catch {
            unmigratedRows.push({ table: spec.table, rowId });
          }
        }
      }
      writeVaultMeta(rawDb, 'vault_key_backend', opts.backend);
      writeVaultMeta(rawDb, 'vault_key_version', unmigratedRows.length === 0 ? '2' : '2-partial');
      if (backupPath) writeVaultMeta(rawDb, 'vault_v2_backup_path', backupPath);
    });
  } finally {
    legacyEnclave.destroy();
  }

  if (unmigratedRows.length > 0) {
    const summary = unmigratedRows.map((r) => `${r.table}:${r.rowId}`).join(', ');
    console.warn(`[matrix-vault] ${unmigratedRows.length} row(s) could not be migrated from legacy v1 key (${summary}). Remove or re-enter them manually.`);
  }

  return {
    status: unmigratedRows.length === 0 ? 'migrated-v2' : 'migrated-v2-partial',
    migratedCount,
    alreadyV2Count,
    unmigratedRows,
    ...(backupPath ? { backupPath } : {}),
  };
}

/**
 * Re-seals a legacy v1 machine-entropy secret blob under `globalEnclave` when importing
 * keys from an older workspace `.matrix/matrix.db` into a v2 `global.db`.
 */
export function reencryptLegacyBlobForGlobal(rawBlob: Uint8Array, globalEnclave: VaultEnclave): Uint8Array {
  if (!rawBlob || rawBlob.byteLength === 0 || globalEnclave.canDecryptSync(rawBlob)) {
    return rawBlob;
  }
  const legacyEnclave = VaultEnclave.createLegacyMachineEnclave();
  try {
    return legacyEnclave.withEphemeralSecretSync(rawBlob, (plainBuf) =>
      globalEnclave.encryptSecretBuffer(plainBuf),
    );
  } catch {
    return rawBlob;
  } finally {
    legacyEnclave.destroy();
  }
}
