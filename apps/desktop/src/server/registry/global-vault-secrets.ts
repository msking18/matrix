/**
 * @fileoverview Vault-backed named MCP/integration secrets (`vault_secrets`), per-workspace
 * trust flags (`workspace_trust`), and per-workspace Vault key allowlists (`workspace_vault_allowlist`)
 * stored in `~/.matrix/global.db` via {@link VaultEnclave} and hydrated into {@link DlpSecretFirewall}.
 */
import { resolve } from 'node:path';
import type { SQLInputValue } from 'node:sqlite';
import { DlpSecretFirewall, extractKeyHint, VaultEnclave } from '../../../../../packages/security-vault/src/index.ts';
import type { MatrixDatabase } from '../../../../../packages/storage/src/index.ts';

export const VAULT_SECRET_KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const DLP_PREFIX = 'vault-secret:';

/** Non-secret metadata view returned to UI/IPC callers for a named Vault secret. */
export interface VaultSecretMetadata { keyName: string; hint: string; updatedAt: string; }
/** Trust & Vault allowlist snapshot for a workspace directory. */
export interface WorkspaceTrustState { workspaceDir: string; trusted: boolean; allowlist: string[]; }

const SECRETS_DDL = `
CREATE TABLE IF NOT EXISTS vault_secrets (
  key_name TEXT PRIMARY KEY,
  encrypted_value BLOB NOT NULL,
  hint TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workspace_trust (
  workspace_dir TEXT PRIMARY KEY,
  trusted INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workspace_vault_allowlist (
  workspace_dir TEXT NOT NULL,
  key_name TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  PRIMARY KEY (workspace_dir, key_name)
);`;

function assertSecretKey(raw: string): string {
  const key = typeof raw === 'string' ? raw.trim() : '';
  if (!VAULT_SECRET_KEY_RE.test(key)) throw new Error(`Invalid Vault secret key "${String(raw)}". Use 1-64 characters [A-Za-z0-9_.-].`);
  return key;
}

function normWs(workspaceDir: string): string {
  const raw = typeof workspaceDir === 'string' ? workspaceDir.trim() : '';
  return raw ? resolve(raw) : '';
}

const wsMatchSql = process.platform === 'win32' ? 'LOWER(workspace_dir) = LOWER(?)' : 'workspace_dir = ?';

/** Manages encrypted named Vault secrets and workspace trust/allowlist gates in `global.db`. */
export class GlobalVaultSecretsStore {
  private readonly vaultDb: MatrixDatabase;
  private readonly enclave: VaultEnclave;
  private readonly dlpFirewall: DlpSecretFirewall;

  constructor(vaultDb: MatrixDatabase, enclave: VaultEnclave, dlpFirewall: DlpSecretFirewall) {
    this.vaultDb = vaultDb;
    this.enclave = enclave;
    this.dlpFirewall = dlpFirewall;
    this.vaultDb.transaction(() => { this.vaultDb.raw.exec(SECRETS_DDL); });
    this.hydrateSecrets();
  }

  /** Registers all sealed Vault secrets into {@link DlpSecretFirewall} on boot. */
  hydrateSecrets(): void {
    const rows = this.vaultDb.raw.prepare('SELECT key_name, encrypted_value FROM vault_secrets').all() as Array<{ key_name: string; encrypted_value: Uint8Array }>;
    for (const row of rows) {
      if (!row.encrypted_value || row.encrypted_value.byteLength === 0) continue;
      try {
        void this.enclave.withEphemeralSecret(row.encrypted_value, (buf) => {
          this.dlpFirewall.registerSecret(`${DLP_PREFIX}${row.key_name}`, buf.toString('utf8'));
        }).catch(() => { /* ignore secrets sealed under a different passphrase */ });
      } catch { /* ignore invalid envelopes on boot */ }
    }
  }

  /** Encrypts and stores a named secret via `VaultEnclave` and registers it in `DlpSecretFirewall`. */
  setSecret(keyName: string, plaintext: string): VaultSecretMetadata {
    const key = assertSecretKey(keyName);
    if (typeof plaintext !== 'string' || plaintext.length === 0) throw new Error('Vault secret value must be a non-empty string.');
    const encrypted = this.enclave.encryptSecret(plaintext);
    const hint = extractKeyHint(plaintext);
    const updatedAt = new Date().toISOString();
    this.vaultDb.raw.prepare(`
      INSERT INTO vault_secrets (key_name, encrypted_value, hint, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(key_name) DO UPDATE SET encrypted_value = excluded.encrypted_value, hint = excluded.hint, updated_at = excluded.updated_at
    `).run(key, encrypted as SQLInputValue, hint, updatedAt);
    this.dlpFirewall.registerSecret(`${DLP_PREFIX}${key}`, plaintext);
    return { keyName: key, hint, updatedAt };
  }

  /** Lists non-secret metadata for all stored Vault secrets (never returns plaintext). */
  listSecrets(): VaultSecretMetadata[] {
    const rows = this.vaultDb.raw.prepare('SELECT key_name, hint, updated_at FROM vault_secrets ORDER BY key_name ASC').all() as Array<{ key_name: string; hint: string; updated_at: string }>;
    return rows.map((r) => ({ keyName: r.key_name, hint: r.hint, updatedAt: r.updated_at }));
  }

  /** Daemon-only helper that ephemerally decrypts a named secret (never expose over IPC/HTTP). */
  async getSecret(keyName: string): Promise<string | null> {
    const key = assertSecretKey(keyName);
    const row = this.vaultDb.raw.prepare('SELECT encrypted_value FROM vault_secrets WHERE key_name = ?').get(key) as { encrypted_value: Uint8Array } | undefined;
    if (!row?.encrypted_value) return null;
    return this.enclave.withEphemeralSecret(row.encrypted_value, (buf) => {
      const value = buf.toString('utf8');
      this.dlpFirewall.registerSecret(`${DLP_PREFIX}${key}`, value);
      return value;
    });
  }

  /** Deletes a named Vault secret, removes allowlist entries, and unregisters DLP fingerprints. */
  deleteSecret(keyName: string): boolean {
    const key = assertSecretKey(keyName);
    let deleted = false;
    this.vaultDb.transaction(() => {
      this.vaultDb.raw.prepare('DELETE FROM workspace_vault_allowlist WHERE key_name = ?').run(key);
      deleted = Number(this.vaultDb.raw.prepare('DELETE FROM vault_secrets WHERE key_name = ?').run(key).changes ?? 0) > 0;
    });
    this.dlpFirewall.unregisterSecret(`${DLP_PREFIX}${key}`);
    return deleted;
  }

  /** Returns whether `workspaceDir` is explicitly trusted for workspace MCP secret access. */
  isWorkspaceTrusted(workspaceDir: string): boolean {
    const dir = normWs(workspaceDir);
    if (!dir) return false;
    const row = this.vaultDb.raw.prepare(`SELECT trusted FROM workspace_trust WHERE ${wsMatchSql}`).get(dir) as { trusted: number } | undefined;
    return Number(row?.trusted ?? 0) === 1;
  }

  /** Sets explicit workspace trust for `.matrix/mcp.json` secret access. */
  setWorkspaceTrusted(workspaceDir: string, trusted: boolean): WorkspaceTrustState {
    const dir = normWs(workspaceDir);
    if (!dir) throw new Error('workspaceDir is required to update workspace trust.');
    const now = new Date().toISOString();
    this.vaultDb.transaction(() => {
      this.vaultDb.raw.prepare(`DELETE FROM workspace_trust WHERE ${wsMatchSql}`).run(dir);
      this.vaultDb.raw.prepare('INSERT INTO workspace_trust (workspace_dir, trusted, updated_at) VALUES (?, ?, ?)').run(dir, trusted ? 1 : 0, now);
    });
    return { workspaceDir: dir, trusted: Boolean(trusted), allowlist: this.listWorkspaceVaultAllowlist(dir) };
  }

  /** Lists Vault key names explicitly allowlisted for `workspaceDir` (defaults to empty). */
  listWorkspaceVaultAllowlist(workspaceDir: string): string[] {
    const dir = normWs(workspaceDir);
    if (!dir) return [];
    const rows = this.vaultDb.raw.prepare(`SELECT key_name FROM workspace_vault_allowlist WHERE ${wsMatchSql} ORDER BY key_name ASC`).all(dir) as Array<{ key_name: string }>;
    return rows.map((r) => r.key_name);
  }

  /** Replaces the per-workspace Vault key allowlist for `workspaceDir`. */
  setWorkspaceVaultAllowlist(workspaceDir: string, keyNames: readonly string[]): string[] {
    const dir = normWs(workspaceDir);
    if (!dir) throw new Error('workspaceDir is required to update workspace Vault allowlist.');
    const normalized = Array.from(new Set((Array.isArray(keyNames) ? keyNames : []).map(assertSecretKey))).sort();
    const now = new Date().toISOString();
    this.vaultDb.transaction(() => {
      this.vaultDb.raw.prepare(`DELETE FROM workspace_vault_allowlist WHERE ${wsMatchSql}`).run(dir);
      const ins = this.vaultDb.raw.prepare('INSERT INTO workspace_vault_allowlist (workspace_dir, key_name, granted_at) VALUES (?, ?, ?)');
      for (const key of normalized) ins.run(dir, key, now);
    });
    return normalized;
  }

  /** Returns whether `keyName` is in `workspace_vault_allowlist` for `workspaceDir`. */
  isKeyAllowedForWorkspace(workspaceDir: string, keyName: string): boolean {
    const dir = normWs(workspaceDir);
    if (!dir) return false;
    const key = assertSecretKey(keyName);
    const row = this.vaultDb.raw.prepare(`SELECT 1 AS ok FROM workspace_vault_allowlist WHERE ${wsMatchSql} AND key_name = ?`).get(dir, key) as { ok?: number } | undefined;
    return Number(row?.ok ?? 0) === 1;
  }

  /** Returns the combined trust + allowlist state for `workspaceDir`. */
  getWorkspaceTrustState(workspaceDir: string): WorkspaceTrustState {
    const dir = normWs(workspaceDir);
    return { workspaceDir: dir, trusted: this.isWorkspaceTrusted(dir), allowlist: this.listWorkspaceVaultAllowlist(dir) };
  }
}
