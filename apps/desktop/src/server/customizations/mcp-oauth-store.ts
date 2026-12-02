/**
 * @fileoverview Encrypted OAuth 2.1 token persistence (`mcp_oauth_tokens`) in `global.db`
 * sealed via {@link VaultEnclave} and fingerprinted in {@link DlpSecretFirewall}.
 */
import type { SQLInputValue } from 'node:sqlite';
import type { DlpSecretFirewall, VaultEnclave } from '../../../../../packages/security-vault/src/index.ts';
import type { MatrixDatabase } from '../../../../../packages/storage/src/index.ts';

const OAUTH_DDL = `
CREATE TABLE IF NOT EXISTS mcp_oauth_tokens (
  token_key TEXT PRIMARY KEY,
  server_id TEXT NOT NULL,
  workspace_id TEXT,
  encrypted_tokens BLOB NOT NULL,
  expires_at TEXT,
  scope TEXT,
  updated_at TEXT NOT NULL
);`;

/** Decrypted OAuth 2.1 token bundle (daemon-only; never return over IPC/HTTP). */
export interface StoredOAuthTokens {
  accessToken: string;
  refreshToken?: string;
  tokenType?: string;
  expiresAt?: string;
  scope?: string;
}

/** Non-secret OAuth connection metadata safe for UI and IPC responses. */
export interface McpOAuthStatus {
  serverId: string;
  tokenKey: string;
  connected: boolean;
  hasRefreshToken: boolean;
  expiresAt?: string;
  scope?: string;
  updatedAt?: string;
}

export interface SaveOAuthTokensInput {
  tokenKey: string;
  serverId: string;
  workspaceId?: string | null;
  accessToken: string;
  refreshToken?: string;
  tokenType?: string;
  expiresAt?: string;
  scope?: string;
}

/** Canonical primary key for OAuth tokens matching MCP pool routing (`global` vs workspace). */
export const buildOAuthTokenKey = (serverId: string, poolKey: string): string => `${poolKey || 'global'}::${serverId}`;

/** Manages VaultEnclave-sealed MCP OAuth 2.1 tokens in `~/.matrix/global.db`. */
export class McpOAuthStore {
  private readonly vaultDb: MatrixDatabase;
  private readonly enclave: VaultEnclave;
  private readonly dlpFirewall: DlpSecretFirewall;

  constructor(vaultDb: MatrixDatabase, enclave: VaultEnclave, dlpFirewall: DlpSecretFirewall) {
    this.vaultDb = vaultDb;
    this.enclave = enclave;
    this.dlpFirewall = dlpFirewall;
    this.vaultDb.transaction(() => { this.vaultDb.raw.exec(OAUTH_DDL); });
    this.hydrateTokens();
  }

  private registerDlp(tokenKey: string, tokens: Partial<StoredOAuthTokens>): void {
    if (tokens.accessToken) this.dlpFirewall.registerSecret(`mcp-oauth:${tokenKey}:access`, tokens.accessToken);
    if (tokens.refreshToken) this.dlpFirewall.registerSecret(`mcp-oauth:${tokenKey}:refresh`, tokens.refreshToken);
  }

  private unregisterDlp(tokenKey: string): void {
    this.dlpFirewall.unregisterSecret(`mcp-oauth:${tokenKey}:access`);
    this.dlpFirewall.unregisterSecret(`mcp-oauth:${tokenKey}:refresh`);
  }

  /** Hydrates existing sealed OAuth tokens into {@link DlpSecretFirewall} on boot. */
  hydrateTokens(): void {
    const rows = this.vaultDb.raw.prepare('SELECT token_key, encrypted_tokens FROM mcp_oauth_tokens').all() as Array<{ token_key: string; encrypted_tokens: Uint8Array }>;
    for (const row of rows) {
      if (!row.encrypted_tokens || row.encrypted_tokens.byteLength === 0) continue;
      try {
        void this.enclave.withEphemeralSecret(row.encrypted_tokens, (buf) => {
          const parsed = JSON.parse(buf.toString('utf8')) as StoredOAuthTokens;
          this.registerDlp(row.token_key, parsed);
        }).catch(() => { /* ignore tokens sealed with another passphrase */ });
      } catch { /* ignore malformed rows on boot */ }
    }
  }

  /** Encrypts and persists OAuth tokens for `tokenKey`, registering DLP fingerprints. */
  saveTokens(input: SaveOAuthTokensInput): McpOAuthStatus {
    const updatedAt = new Date().toISOString();
    const bundle: StoredOAuthTokens = {
      accessToken: input.accessToken,
      ...(input.refreshToken ? { refreshToken: input.refreshToken } : {}),
      ...(input.tokenType ? { tokenType: input.tokenType } : {}),
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      ...(input.scope ? { scope: input.scope } : {}),
    };
    const encrypted = this.enclave.encryptSecret(JSON.stringify(bundle));
    this.vaultDb.raw.prepare(`
      INSERT INTO mcp_oauth_tokens (token_key, server_id, workspace_id, encrypted_tokens, expires_at, scope, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(token_key) DO UPDATE SET
        server_id = excluded.server_id,
        workspace_id = excluded.workspace_id,
        encrypted_tokens = excluded.encrypted_tokens,
        expires_at = excluded.expires_at,
        scope = excluded.scope,
        updated_at = excluded.updated_at
    `).run(
      input.tokenKey,
      input.serverId,
      (input.workspaceId ?? null) as SQLInputValue,
      encrypted as SQLInputValue,
      (input.expiresAt ?? null) as SQLInputValue,
      (input.scope ?? null) as SQLInputValue,
      updatedAt,
    );
    this.registerDlp(input.tokenKey, bundle);
    return {
      serverId: input.serverId,
      tokenKey: input.tokenKey,
      connected: true,
      hasRefreshToken: Boolean(input.refreshToken),
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      ...(input.scope ? { scope: input.scope } : {}),
      updatedAt,
    };
  }

  /** Ephemerally decrypts stored OAuth tokens for daemon-side HTTP Bearer injection. */
  async getTokens(tokenKey: string): Promise<StoredOAuthTokens | null> {
    const row = this.vaultDb.raw.prepare('SELECT encrypted_tokens FROM mcp_oauth_tokens WHERE token_key = ?').get(tokenKey) as { encrypted_tokens: Uint8Array } | undefined;
    if (!row?.encrypted_tokens || row.encrypted_tokens.byteLength === 0) return null;
    return this.enclave.withEphemeralSecret(row.encrypted_tokens, (buf) => {
      const parsed = JSON.parse(buf.toString('utf8')) as StoredOAuthTokens;
      this.registerDlp(tokenKey, parsed);
      return parsed;
    });
  }

  /** Returns sanitized non-secret OAuth status for `tokenKey`. */
  async getStatus(tokenKey: string, serverId: string): Promise<McpOAuthStatus> {
    const row = this.vaultDb.raw.prepare('SELECT expires_at, scope, updated_at FROM mcp_oauth_tokens WHERE token_key = ?').get(tokenKey) as { expires_at?: string | null; scope?: string | null; updated_at: string } | undefined;
    if (!row) return { serverId, tokenKey, connected: false, hasRefreshToken: false };
    let hasRefreshToken = false;
    try { hasRefreshToken = Boolean((await this.getTokens(tokenKey))?.refreshToken); } catch { /* ignore */ }
    return {
      serverId,
      tokenKey,
      connected: true,
      hasRefreshToken,
      ...(row.expires_at ? { expiresAt: row.expires_at } : {}),
      ...(row.scope ? { scope: row.scope } : {}),
      updatedAt: row.updated_at,
    };
  }

  /** Wipes stored encrypted tokens for `tokenKey` and unregisters DLP fingerprints. */
  deleteTokens(tokenKey: string): boolean {
    const changes = Number(this.vaultDb.raw.prepare('DELETE FROM mcp_oauth_tokens WHERE token_key = ?').run(tokenKey).changes ?? 0);
    this.unregisterDlp(tokenKey);
    return changes > 0;
  }
}
