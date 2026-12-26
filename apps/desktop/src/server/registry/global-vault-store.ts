/**
 * @fileoverview Global API key vault, discovered model catalog, and DLP secret firewall
 * backed by `~/.matrix/global.db` so provider keys are shared across all workspaces.
 */
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import {
  DlpSecretFirewall,
  VaultEnclave,
  resolveKeyDirForDbPath,
  resolveOrCreateOsKeychainSecret,
  type OsKeychainBackend,
} from '../../../../../packages/security-vault/src/index.ts';
import { ApiKeysRepository, type MatrixDatabase } from '../../../../../packages/storage/src/index.ts';
import { GlobalVaultSecretsStore } from './global-vault-secrets.ts';
import {
  ensureVaultMetaTable,
  migrateVaultToKeyVersion2,
  readVaultMeta,
  reencryptLegacyBlobForGlobal,
} from './vault-migration.helper.ts';

/** Global vault facade exposing repositories, enclave, DLP firewall, and named secrets over `global.db`. */
export interface GlobalVaultStore {
  readonly vaultDb: MatrixDatabase;
  readonly keysRepo: ApiKeysRepository;
  readonly enclave: VaultEnclave;
  readonly dlpFirewall: DlpSecretFirewall;
  readonly secrets: GlobalVaultSecretsStore;
  readonly keyBackend: OsKeychainBackend;
  readonly keyWarning?: string;
  destroy(): void;
}

const VAULT_DDL = `
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY, provider TEXT NOT NULL, label TEXT NOT NULL,
  encrypted_key BLOB NOT NULL, key_hint TEXT NOT NULL,
  daily_budget_usd REAL, monthly_budget_usd REAL,
  remote_credit_limit_usd REAL, remote_credit_remaining_usd REAL, remote_usage_usd REAL, last_remote_sync_at TEXT,
  daily_token_limit INTEGER, monthly_token_limit INTEGER,
  alert_threshold_pct REAL DEFAULT 0.80, hard_stop_on_limit INTEGER DEFAULT 1,
  is_free_tier INTEGER NOT NULL DEFAULT 0, status TEXT DEFAULT 'ACTIVE', created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS discovered_models (
  id TEXT PRIMARY KEY, api_key_id TEXT REFERENCES api_keys(id),
  provider TEXT NOT NULL, model_id TEXT NOT NULL, display_name TEXT NOT NULL,
  context_window INTEGER NOT NULL, max_output_tokens INTEGER,
  supports_tools INTEGER DEFAULT 1, supports_thinking INTEGER DEFAULT 0,
  supports_caching INTEGER DEFAULT 0, supports_vision INTEGER DEFAULT 0,
  quantization TEXT, estimated_vram_mb INTEGER, is_loaded_in_vram INTEGER DEFAULT 0,
  input_cost_per_1m_usd REAL DEFAULT 0, output_cost_per_1m_usd REAL DEFAULT 0, cached_read_cost_per_1m_usd REAL DEFAULT 0,
  upstream_endpoints_json TEXT, is_visible INTEGER NOT NULL DEFAULT 1,
  default_thinking_level TEXT NOT NULL DEFAULT 'auto', last_discovered_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_models_key_provider ON discovered_models(api_key_id, provider);`;

type SqlRow = Record<string, unknown>;

function ensureColumn(rawDb: DatabaseSync, table: string, column: string, definition: string): void {
  const cols = rawDb.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
  if (!cols.some((c) => c.name === column)) rawDb.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
}

function createVaultDbFacade(rawDb: DatabaseSync): MatrixDatabase {
  let depth = 0;
  return {
    get raw(): DatabaseSync { return rawDb; },
    close(): void { rawDb.close(); },
    transaction<T>(fn: () => T): T {
      if (depth === 0) {
        rawDb.exec('BEGIN IMMEDIATE;');
        depth = 1;
        try {
          const res = fn();
          rawDb.exec('COMMIT;');
          return res;
        } catch (err) {
          try { rawDb.exec('ROLLBACK;'); } catch { /* ignore secondary rollback error */ }
          throw err;
        } finally { depth = 0; }
      }
      const sp = `matrix_vault_sp_${depth}`;
      rawDb.exec(`SAVEPOINT ${sp};`);
      depth += 1;
      try {
        const res = fn();
        rawDb.exec(`RELEASE SAVEPOINT ${sp};`);
        return res;
      } catch (err) {
        try { rawDb.exec(`ROLLBACK TO SAVEPOINT ${sp};`); rawDb.exec(`RELEASE SAVEPOINT ${sp};`); } catch { /* ignore */ }
        throw err;
      } finally { depth -= 1; }
    },
  } as MatrixDatabase;
}

function hydrateActiveKeys(keysRepo: ApiKeysRepository, enclave: VaultEnclave, dlpFirewall: DlpSecretFirewall): void {
  for (const key of keysRepo.listKeys()) {
    if (key.status !== 'ACTIVE' || key.encryptedKey.byteLength === 0) continue;
    try {
      void enclave.withEphemeralSecret(key.encryptedKey, (buf) => {
        dlpFirewall.registerSecret(key.id, buf.toString('utf8'));
      }).catch(() => { /* non-fatal: passphrase may differ */ });
    } catch { /* non-fatal: passphrase may differ */ }
  }
}

/** Creates and initializes the global API key vault store on top of `global.db`. */
export function createGlobalVaultStore(
  rawDb: DatabaseSync,
  options?: { masterPassphrase?: string; dbPath?: string },
): GlobalVaultStore {
  const vaultDb = createVaultDbFacade(rawDb);
  vaultDb.transaction(() => {
    rawDb.exec(VAULT_DDL);
    ensureColumn(rawDb, 'api_keys', 'is_free_tier', 'INTEGER NOT NULL DEFAULT 0');
    ensureColumn(rawDb, 'discovered_models', 'is_visible', 'INTEGER NOT NULL DEFAULT 1');
    ensureColumn(rawDb, 'discovered_models', 'default_thinking_level', "TEXT NOT NULL DEFAULT 'auto'");
    ensureVaultMetaTable(rawDb);
  });

  const passphrase = options?.masterPassphrase ?? (process.env.MATRIX_VAULT_PASSPHRASE?.trim() || undefined);
  const pinnedBackend = !passphrase
    ? (readVaultMeta(rawDb, 'vault_key_backend') as OsKeychainBackend | null)
    : null;
  const keyDir = resolveKeyDirForDbPath(options?.dbPath);
  const keyResult = resolveOrCreateOsKeychainSecret({
    keyDir,
    explicitPassphrase: passphrase,
    pinnedBackend,
  });

  let enclave: VaultEnclave;
  try {
    enclave = new VaultEnclave(keyResult.secret);
  } finally {
    keyResult.secret.fill(0);
  }

  migrateVaultToKeyVersion2({
    vaultDb,
    dbPath: options?.dbPath,
    newEnclave: enclave,
    backend: keyResult.backend,
    isEnvOverride: keyResult.backend === 'env-override',
  });

  const dlpFirewall = new DlpSecretFirewall();
  const keysRepo = new ApiKeysRepository(vaultDb);
  const secrets = new GlobalVaultSecretsStore(vaultDb, enclave, dlpFirewall);
  hydrateActiveKeys(keysRepo, enclave, dlpFirewall);

  return {
    vaultDb,
    keysRepo,
    enclave,
    dlpFirewall,
    secrets,
    keyBackend: keyResult.backend,
    ...(keyResult.warning ? { keyWarning: keyResult.warning } : {}),
    destroy: () => { enclave.destroy(); },
  };
}

/** Migrates legacy workspace `api_keys` and `discovered_models` rows into `global.db` idempotently. */
export function migrateWorkspaceKeysToGlobal(
  wsDb: MatrixDatabase,
  globalVault: GlobalVaultStore,
): { migratedKeys: number; migratedModels: number } {
  const tables = new Set(
    (wsDb.raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('api_keys', 'discovered_models')`).all() as Array<{ name: string }>).map((r) => r.name),
  );
  let migratedKeys = 0;
  let migratedModels = 0;

  globalVault.vaultDb.transaction(() => {
    if (tables.has('api_keys')) {
      const insertKey = globalVault.vaultDb.raw.prepare(`
        INSERT OR IGNORE INTO api_keys (
          id, provider, label, encrypted_key, key_hint, daily_budget_usd, monthly_budget_usd,
          remote_credit_limit_usd, remote_credit_remaining_usd, remote_usage_usd, last_remote_sync_at,
          daily_token_limit, monthly_token_limit, alert_threshold_pct, hard_stop_on_limit, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const r of wsDb.raw.prepare('SELECT * FROM api_keys').all() as SqlRow[]) {
        const sealedKey = reencryptLegacyBlobForGlobal(r.encrypted_key as Uint8Array, globalVault.enclave);
        const res = insertKey.run(
          r.id as SQLInputValue, r.provider as SQLInputValue, r.label as SQLInputValue,
          sealedKey as SQLInputValue, r.key_hint as SQLInputValue,
          (r.daily_budget_usd ?? null) as SQLInputValue, (r.monthly_budget_usd ?? null) as SQLInputValue,
          (r.remote_credit_limit_usd ?? null) as SQLInputValue, (r.remote_credit_remaining_usd ?? null) as SQLInputValue,
          (r.remote_usage_usd ?? null) as SQLInputValue, (r.last_remote_sync_at ?? null) as SQLInputValue,
          (r.daily_token_limit ?? null) as SQLInputValue, (r.monthly_token_limit ?? null) as SQLInputValue,
          (r.alert_threshold_pct ?? 0.8) as SQLInputValue, (r.hard_stop_on_limit ?? 1) as SQLInputValue,
          (r.status ?? 'ACTIVE') as SQLInputValue, r.created_at as SQLInputValue,
        );
        migratedKeys += Number(res.changes ?? 0);
      }
    }

    if (tables.has('discovered_models')) {
      const insertModel = globalVault.vaultDb.raw.prepare(`
        INSERT OR IGNORE INTO discovered_models (
          id, api_key_id, provider, model_id, display_name, context_window, max_output_tokens,
          supports_tools, supports_thinking, supports_caching, supports_vision, quantization,
          estimated_vram_mb, is_loaded_in_vram, input_cost_per_1m_usd, output_cost_per_1m_usd,
          cached_read_cost_per_1m_usd, upstream_endpoints_json, is_visible, default_thinking_level, last_discovered_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const r of wsDb.raw.prepare('SELECT * FROM discovered_models').all() as SqlRow[]) {
        const res = insertModel.run(
          r.id as SQLInputValue, (r.api_key_id ?? null) as SQLInputValue, r.provider as SQLInputValue,
          r.model_id as SQLInputValue, r.display_name as SQLInputValue, r.context_window as SQLInputValue,
          (r.max_output_tokens ?? null) as SQLInputValue, (r.supports_tools ?? 1) as SQLInputValue,
          (r.supports_thinking ?? 0) as SQLInputValue, (r.supports_caching ?? 0) as SQLInputValue,
          (r.supports_vision ?? 0) as SQLInputValue, (r.quantization ?? null) as SQLInputValue,
          (r.estimated_vram_mb ?? null) as SQLInputValue, (r.is_loaded_in_vram ?? 0) as SQLInputValue,
          (r.input_cost_per_1m_usd ?? 0) as SQLInputValue, (r.output_cost_per_1m_usd ?? 0) as SQLInputValue,
          (r.cached_read_cost_per_1m_usd ?? 0) as SQLInputValue, (r.upstream_endpoints_json ?? null) as SQLInputValue,
          (r.is_visible ?? 1) as SQLInputValue, (r.default_thinking_level ?? 'auto') as SQLInputValue,
          r.last_discovered_at as SQLInputValue,
        );
        migratedModels += Number(res.changes ?? 0);
      }
    }
  });

  if (migratedKeys > 0) hydrateActiveKeys(globalVault.keysRepo, globalVault.enclave, globalVault.dlpFirewall);
  return { migratedKeys, migratedModels };
}
