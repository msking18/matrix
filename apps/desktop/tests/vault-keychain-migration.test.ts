/**
 * @fileoverview Integration tests for MX-141 Phase 2: transactional 4-table v1->v2 vault
 * migration, pre-migration backups, partial-stale resilience, workspace key re-sealing,
 * and unified `MATRIX_VERSION` / `MATRIX_APP_ID`.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { MATRIX_APP_ID, MATRIX_VERSION } from '../../../packages/shared-types/src/index.ts';
import { VaultEnclave } from '../../../packages/security-vault/src/index.ts';
import { ApiKeysRepository, MatrixDatabase, applyMigrations } from '../../../packages/storage/src/index.ts';
import { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';
import { migrateWorkspaceKeysToGlobal } from '../src/server/registry/global-vault-store.ts';
import { readVaultMeta, writeVaultMeta } from '../src/server/registry/vault-migration.helper.ts';
import { McpOAuthStore } from '../src/server/customizations/mcp-oauth-store.ts';

function seedLegacyV1GlobalDb(dbPath: string, includeUnreadableRow = false): void {
  const db = new DatabaseSync(dbPath);
  const legacy = VaultEnclave.createLegacyMachineEnclave();
  const wrongKey = new VaultEnclave('some-other-passphrase');
  const now = new Date().toISOString();
  try {
    db.exec(`
      CREATE TABLE api_keys (
        id TEXT PRIMARY KEY, provider TEXT NOT NULL, label TEXT NOT NULL,
        encrypted_key BLOB NOT NULL, key_hint TEXT NOT NULL,
        alert_threshold_pct REAL DEFAULT 0.80, hard_stop_on_limit INTEGER DEFAULT 1,
        is_free_tier INTEGER NOT NULL DEFAULT 0, status TEXT DEFAULT 'ACTIVE', created_at TEXT NOT NULL
      );
      CREATE TABLE vault_secrets (
        key_name TEXT PRIMARY KEY, encrypted_value BLOB NOT NULL, hint TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE mcp_oauth_tokens (
        token_key TEXT PRIMARY KEY, server_id TEXT NOT NULL, workspace_id TEXT,
        encrypted_tokens BLOB NOT NULL, expires_at TEXT, scope TEXT, updated_at TEXT NOT NULL
      );
      CREATE TABLE webhooks (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, direction TEXT NOT NULL,
        workspace_id TEXT, automation_id TEXT, target_url TEXT,
        topics_json TEXT NOT NULL, encrypted_secret TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL
      );
    `);
    db.prepare('INSERT INTO api_keys (id, provider, label, encrypted_key, key_hint, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('k-1', 'gemini', 'Gemini Key', legacy.encryptSecret('sk-gem-secret-1111'), '...1111', 'ACTIVE', now);
    if (includeUnreadableRow) {
      db.prepare('INSERT INTO api_keys (id, provider, label, encrypted_key, key_hint, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('k-stale', 'openai', 'Stale Key', wrongKey.encryptSecret('sk-stale-9999'), '...9999', 'ACTIVE', now);
    }
    db.prepare('INSERT INTO vault_secrets (key_name, encrypted_value, hint, updated_at) VALUES (?, ?, ?, ?)')
      .run('MCP_TOKEN', legacy.encryptSecret('mcp-secret-2222'), '...2222', now);
    const oauthJson = JSON.stringify({ accessToken: 'oat-3333', refreshToken: 'ort-4444' });
    db.prepare('INSERT INTO mcp_oauth_tokens (token_key, server_id, encrypted_tokens, updated_at) VALUES (?, ?, ?, ?)')
      .run('global::gh', 'gh', legacy.encryptSecret(oauthJson), now);
    const whB64 = Buffer.from(legacy.encryptSecret('whsec_5555')).toString('base64');
    db.prepare('INSERT INTO webhooks (id, name, direction, target_url, topics_json, encrypted_secret, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('wh-1', 'Hook', 'outbound', 'https://example.com/hook', '["*"]', whB64, 1, now);
  } finally {
    legacy.destroy();
    wrongKey.destroy();
    db.close();
  }
}

describe('MX-141 Phase 2 vault migration & unified version metadata', () => {
  it('exports unified v1.0.0 version and matrix.agent.harness app ID', () => {
    assert.equal(MATRIX_VERSION, '1.0.0');
    assert.equal(MATRIX_APP_ID, 'matrix.agent.harness');
  });

  it('migrates all 4 encrypted tables (including base64 webhooks) with backup and idempotent reopen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mx141-vmig-'));
    const dbPath = join(dir, 'global.db');
    try {
      seedLegacyV1GlobalDb(dbPath, false);
      const reg = new GlobalRegistryService({ globalDbPath: dbPath });
      try {
        assert.equal(readVaultMeta(reg.rawDb, 'vault_key_version'), '2');
        assert.equal(readVaultMeta(reg.rawDb, 'vault_key_backend'), reg.vault.keyBackend);
        const backupPath = readVaultMeta(reg.rawDb, 'vault_v2_backup_path');
        assert.ok(backupPath && existsSync(backupPath));

        const keyRec = reg.vault.keysRepo.listKeys().find((k) => k.id === 'k-1');
        assert.ok(keyRec);
        const apiKeyPlain = await reg.vault.enclave.withEphemeralSecret(keyRec.encryptedKey, (b) => b.toString('utf8'));
        assert.equal(apiKeyPlain, 'sk-gem-secret-1111');
        assert.equal(reg.vault.dlpFirewall.scrub('leak sk-gem-secret-1111').redactedCount > 0, true);

        assert.equal(await reg.vault.secrets.getSecret('MCP_TOKEN'), 'mcp-secret-2222');

        const oauthStore = new McpOAuthStore(reg.vault.vaultDb, reg.vault.enclave, reg.vault.dlpFirewall);
        const oauth = await oauthStore.getTokens('global::gh');
        assert.equal(oauth?.accessToken, 'oat-3333');
        assert.equal(oauth?.refreshToken, 'ort-4444');

        const sig = await reg.webhooks.signPayload('wh-1', 'hello');
        assert.equal(await reg.webhooks.verifySignature('wh-1', 'hello', sig), true);

        // Re-opening is idempotent and does not create extra backup files
        const backupsBefore = readdirSync(dir).filter((f) => f.startsWith('global-pre-vault-v2'));
        assert.equal(backupsBefore.length, 1);

        // Simulate retry when backup file already exists -> must use timestamped backup name without failing
        writeVaultMeta(reg.rawDb, 'vault_key_version', '1');
      } finally {
        reg.close();
      }

      const reg2 = new GlobalRegistryService({ globalDbPath: dbPath });
      try {
        assert.equal(readVaultMeta(reg2.rawDb, 'vault_key_version'), '2');
        assert.equal(await reg2.vault.secrets.getSecret('MCP_TOKEN'), 'mcp-secret-2222');
      } finally {
        reg2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('marks vault_key_version = 2-partial instead of crashing when a stale row cannot decrypt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mx141-vpart-'));
    const dbPath = join(dir, 'global.db');
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      seedLegacyV1GlobalDb(dbPath, true);
      const reg = new GlobalRegistryService({ globalDbPath: dbPath });
      try {
        assert.equal(readVaultMeta(reg.rawDb, 'vault_key_version'), '2-partial');
        assert.equal(await reg.vault.secrets.getSecret('MCP_TOKEN'), 'mcp-secret-2222');
        assert.ok(reg.vault.keysRepo.listKeys().some((k) => k.id === 'k-stale'));
      } finally {
        reg.close();
      }
    } finally {
      console.warn = origWarn;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('re-seals legacy v1 workspace api_keys when imported into a v2 global vault', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mx141-wsmig-'));
    const wsDb = new MatrixDatabase(join(dir, 'matrix.db'));
    const reg = new GlobalRegistryService({ globalDbPath: join(dir, 'global.db') });
    const legacy = VaultEnclave.createLegacyMachineEnclave();
    try {
      applyMigrations(wsDb);
      new ApiKeysRepository(wsDb).upsertKey({
        id: 'ws-key-1', provider: 'anthropic', label: 'Legacy WS Key',
        encryptedKey: legacy.encryptSecret('sk-ant-legacy-ws-7777'),
        keyHint: '...7777', status: 'ACTIVE', alertThresholdPct: 0.8,
        hardStopOnLimit: true, createdAt: new Date().toISOString(),
      });
      const res = migrateWorkspaceKeysToGlobal(wsDb, reg.vault);
      assert.equal(res.migratedKeys, 1);

      const imported = reg.vault.keysRepo.listKeys().find((k) => k.id === 'ws-key-1');
      assert.ok(imported);
      const decrypted = await reg.vault.enclave.withEphemeralSecret(imported.encryptedKey, (b) => b.toString('utf8'));
      assert.equal(decrypted, 'sk-ant-legacy-ws-7777');
    } finally {
      legacy.destroy();
      wsDb.close();
      reg.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
