/**
 * @fileoverview Shared Platform API permission scopes, scoped token records,
 * and zero-trust authentication principal types (`#3`).
 */

/** Canonical list of all 18 Matrix Platform API & Plugin permission scopes. */
export const ALL_PERMISSION_SCOPES = [
  'workspaces:read',
  'turns:read',
  'turns:write',
  'tasks:read',
  'tasks:write',
  'swarms:read',
  'swarms:write',
  'mcp:invoke',
  'provenance:read',
  'finops:read',
  'automations:trigger',
  'approvals:resolve',
  'proxy:invoke',
  'hooks:policy',
  'hooks:observe',
  'tools:register',
  'providers:register',
  'ui:panel',
] as const;

/** Unified permission scope union shared across API tokens, MCP server, and plugins. */
export type PermissionScope = (typeof ALL_PERMISSION_SCOPES)[number];

/** Sanitized metadata for a user-created SHA-256 scoped API token. */
export interface ApiTokenRecord {
  id: string;
  name: string;
  tokenPrefix: string;
  scopes: PermissionScope[];
  workspaceIds: string[] | null;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
}

/** Input payload for minting a new scoped API token. */
export interface CreateApiTokenInput {
  name: string;
  scopes: PermissionScope[];
  workspaceIds?: string[] | null;
  expiresAt?: string | null;
}

/** One-time creation response containing the plaintext `mtx_tok_*` secret. */
export interface CreateApiTokenResult {
  record: ApiTokenRecord;
  plaintextToken: string;
}

/** Resolved authentication principal for an inbound HTTP/WS control-plane request. */
export type AuthPrincipal =
  | { kind: 'session'; scopes: '*' }
  | {
      kind: 'api_token';
      tokenId: string;
      name: string;
      scopes: PermissionScope[];
      workspaceIds: string[] | null;
    };
