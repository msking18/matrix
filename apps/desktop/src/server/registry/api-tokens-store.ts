/**
 * @fileoverview SHA-256 hashed scoped API token store (`api_tokens` in `~/.matrix/global.db`).
 * Plaintext `mtx_tok_*` tokens are returned once on creation and never persisted.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  ALL_PERMISSION_SCOPES,
  type ApiTokenRecord,
  type AuthPrincipal,
  type CreateApiTokenInput,
  type CreateApiTokenResult,
  type PermissionScope,
} from '../../../../../packages/shared-types/src/index.ts';

const API_TOKENS_DDL = `
CREATE TABLE IF NOT EXISTS api_tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_prefix TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  scopes_json TEXT NOT NULL,
  workspace_ids_json TEXT,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  expires_at TEXT,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_api_tokens_hash ON api_tokens(token_hash);`;

const VALID_SCOPES = new Set<string>(ALL_PERMISSION_SCOPES);

function hashToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

function parseJsonArray(raw: unknown): string[] | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : null;
  } catch {
    return null;
  }
}

function mapTokenRow(row: Record<string, unknown>): ApiTokenRecord {
  const scopes = (parseJsonArray(row.scopes_json) ?? []).filter((s): s is PermissionScope => VALID_SCOPES.has(s));
  return {
    id: String(row.id),
    name: String(row.name),
    tokenPrefix: String(row.token_prefix),
    scopes,
    workspaceIds: parseJsonArray(row.workspace_ids_json),
    createdAt: String(row.created_at),
    lastUsedAt: row.last_used_at ? String(row.last_used_at) : null,
    expiresAt: row.expires_at ? String(row.expires_at) : null,
    revokedAt: row.revoked_at ? String(row.revoked_at) : null,
  };
}

/** Manages user-created SHA-256 scoped API tokens in `~/.matrix/global.db`. */
export class ApiTokensStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    this.#db.exec(API_TOKENS_DDL);
  }

  /** Creates a new scoped API token, returning the plaintext secret once. */
  createToken(input: CreateApiTokenInput): CreateApiTokenResult {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name) throw new Error('Token name must be non-empty');
    if (!Array.isArray(input.scopes) || input.scopes.length === 0) {
      throw new Error('At least one PermissionScope is required');
    }
    const uniqueScopes: PermissionScope[] = [];
    for (const scope of input.scopes) {
      if (!VALID_SCOPES.has(scope)) throw new Error(`Invalid permission scope: "${String(scope)}"`);
      if (!uniqueScopes.includes(scope)) uniqueScopes.push(scope);
    }
    const workspaceIds = Array.isArray(input.workspaceIds)
      ? input.workspaceIds.map((w) => String(w).trim()).filter(Boolean)
      : null;
    if (workspaceIds && workspaceIds.length === 0) {
      throw new Error('workspaceIds must be null or a non-empty list of workspace IDs');
    }
    let expiresAt: string | null = null;
    if (input.expiresAt) {
      const ms = Date.parse(input.expiresAt);
      if (!Number.isFinite(ms)) throw new Error(`Invalid expiresAt timestamp: "${input.expiresAt}"`);
      expiresAt = new Date(ms).toISOString();
    }

    const id = `tok-${randomUUID().slice(0, 12)}`;
    const plaintextToken = `mtx_tok_${randomBytes(24).toString('hex')}`;
    const tokenPrefix = plaintextToken.slice(0, 16);
    const tokenHash = hashToken(plaintextToken);
    const createdAt = new Date().toISOString();

    this.#db.prepare(
      `INSERT INTO api_tokens (id, name, token_prefix, token_hash, scopes_json, workspace_ids_json, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      name,
      tokenPrefix,
      tokenHash,
      JSON.stringify(uniqueScopes),
      workspaceIds ? JSON.stringify(workspaceIds) : null,
      createdAt,
      expiresAt,
    );

    return {
      plaintextToken,
      record: {
        id,
        name,
        tokenPrefix,
        scopes: uniqueScopes,
        workspaceIds,
        createdAt,
        lastUsedAt: null,
        expiresAt,
        revokedAt: null,
      },
    };
  }

  /** Verifies a plaintext `mtx_tok_*` token, updating `last_used_at` on match. */
  verifyToken(rawToken: string): AuthPrincipal | null {
    const trimmed = typeof rawToken === 'string' ? rawToken.trim() : '';
    if (!trimmed.startsWith('mtx_tok_')) return null;
    const row = this.#db
      .prepare('SELECT * FROM api_tokens WHERE token_hash = ?')
      .get(hashToken(trimmed)) as Record<string, unknown> | undefined;
    if (!row || row.revoked_at) return null;
    if (row.expires_at && Date.parse(String(row.expires_at)) <= Date.now()) return null;

    const record = mapTokenRow(row);
    this.#db
      .prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?')
      .run(new Date().toISOString(), record.id);

    return {
      kind: 'api_token',
      tokenId: record.id,
      name: record.name,
      scopes: record.scopes,
      workspaceIds: record.workspaceIds,
    };
  }

  /** Lists all token metadata records (never exposes hashes or secrets). */
  listTokens(): ApiTokenRecord[] {
    const rows = this.#db
      .prepare('SELECT * FROM api_tokens ORDER BY created_at DESC, id ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapTokenRow);
  }

  /** Revokes an active API token by ID. Returns `true` if updated. */
  revokeToken(tokenId: string): boolean {
    const id = typeof tokenId === 'string' ? tokenId.trim() : '';
    if (!id) return false;
    const res = this.#db
      .prepare('UPDATE api_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?')
      .run(new Date().toISOString(), id);
    return Number(res.changes ?? 0) > 0;
  }
}
