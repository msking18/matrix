/**
 * @fileoverview Zero-trust request principal resolution and permission scope enforcement
 * for internal daemon sessions and external SHA-256 scoped API tokens.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthPrincipal, PermissionScope } from '../../../../../packages/shared-types/src/index.ts';
import { verifyDaemonAuth } from '../http/daemon-auth.helper.ts';
import { sendJson } from '../http/http-utils.helper.ts';
import type { ApiTokensStore } from '../registry/api-tokens-store.ts';

/** Extracts a Bearer token or `x-api-key` credential from HTTP headers. */
export function extractApiCredential(req: IncomingMessage): string {
  const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
  if (authHeader.length > 7 && authHeader.slice(0, 7).toLowerCase() === 'bearer ') {
    return authHeader.slice(7).trim();
  }
  const apiKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '';
  return apiKey;
}

/**
 * Resolves the authenticated {@link AuthPrincipal} from either the internal daemon
 * `sessionToken` (Bearer or HttpOnly cookie) or a SHA-256 scoped `mtx_tok_*` API token.
 */
export function resolveRequestPrincipal(
  req: IncomingMessage,
  sessionToken: string,
  apiTokensStore?: ApiTokensStore,
): AuthPrincipal | null {
  if (verifyDaemonAuth(req, sessionToken)) {
    return { kind: 'session', scopes: '*' };
  }
  if (!apiTokensStore) return null;
  const rawToken = extractApiCredential(req);
  if (!rawToken) return null;
  return apiTokensStore.verifyToken(rawToken);
}

/** Checks whether `principal` holds `scope` (and optional `workspaceId` access). */
export function hasScope(
  principal: AuthPrincipal,
  scope: PermissionScope,
  workspaceId?: string,
): boolean {
  if (principal.kind === 'session') return true;
  if (!principal.scopes.includes(scope)) return false;
  if (workspaceId && principal.workspaceIds !== null) {
    return principal.workspaceIds.includes(workspaceId);
  }
  return true;
}

/** Enforces `scope` (and optional `workspaceId`), sending `403` JSON on failure. */
export function requireScope(
  res: ServerResponse,
  principal: AuthPrincipal,
  scope: PermissionScope,
  workspaceId?: string,
): boolean {
  if (hasScope(principal, scope, workspaceId)) return true;
  sendJson(res, 403, {
    ok: false,
    error: workspaceId
      ? `Forbidden: missing scope "${scope}" or workspace access for "${workspaceId}"`
      : `Forbidden: missing required scope "${scope}"`,
  });
  return false;
}

/** Enforces internal daemon session principal (`kind === 'session'`), sending `403` otherwise. */
export function requireSessionPrincipal(res: ServerResponse, principal: AuthPrincipal): boolean {
  if (principal.kind === 'session') return true;
  sendJson(res, 403, { ok: false, error: 'Forbidden: route requires internal daemon session authentication' });
  return false;
}
