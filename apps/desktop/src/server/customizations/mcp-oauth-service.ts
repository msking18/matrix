/**
 * @fileoverview OAuth 2.1 + S256 PKCE loopback flow for remote Streamable HTTP / SSE MCP servers.
 * Manages single-use 10-minute state nonces, token exchange, 60s near-expiry auto-refresh,
 * 401 -> `auth_required` diagnostics transitions, and clean disconnect.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { GlobalVaultStore } from '../registry/global-vault-store.ts';
import type { McpDiagnosticsService } from './mcp-diagnostics.helper.ts';
import { assertSafeOAuthUrl, discoverOAuthMetadata, isHttp401Error, postOAuthTokenEndpoint } from './mcp-oauth-discovery.helper.ts';
import { buildOAuthTokenKey, McpOAuthStore, type McpOAuthStatus } from './mcp-oauth-store.ts';
import type { McpOAuthConfig, McpRegistryScope } from './mcp-registry.helper.ts';

const DEFAULT_PENDING_TTL_MS = 10 * 60_000;
const REFRESH_MARGIN_MS = 60_000;

export interface McpOAuthServerTarget {
  serverId: string; scope: McpRegistryScope; perWorkspace?: boolean; url?: string; oauth?: McpOAuthConfig;
}
export interface McpOAuthStartResult {
  ok: true; serverId: string; authorizationUrl: string; state: string; redirectUri: string; expiresAt: string;
}
export interface McpOAuthCallbackResult {
  ok: boolean; status: number; serverId?: string; scope?: string; error?: string;
}
export interface McpOAuthDisconnectResult {
  ok: true; serverId: string; disconnected: boolean;
}
interface PendingOAuthFlow {
  state: string; serverId: string; tokenKey: string; poolKey: string; workspaceId?: string;
  codeVerifier: string; tokenEndpoint: string; redirectUri: string; clientId: string;
  expiresAt: number; onConnected?: () => Promise<void> | void;
}

export const resolveOAuthPoolKey = (scope: McpRegistryScope, perWorkspace?: boolean, workspaceId?: string): string =>
  scope === 'global' && !perWorkspace ? 'global' : (workspaceId?.trim() || 'workspace');

export class McpOAuthService {
  private readonly store: McpOAuthStore;
  private readonly diagnostics?: McpDiagnosticsService;
  private readonly dlpFirewall: GlobalVaultStore['dlpFirewall'];
  private readonly fetchFn: typeof fetch;
  private readonly pendingTtlMs: number;
  private redirectBaseUrl: string;
  private readonly pendingFlows = new Map<string, PendingOAuthFlow>();
  private readonly refreshInFlight = new Map<string, Promise<string | null>>();

  constructor(opts: {
    globalVault: GlobalVaultStore; diagnostics?: McpDiagnosticsService;
    redirectBaseUrl?: string; fetchFn?: typeof fetch; pendingTtlMs?: number;
  }) {
    this.store = new McpOAuthStore(opts.globalVault.vaultDb, opts.globalVault.enclave, opts.globalVault.dlpFirewall);
    this.dlpFirewall = opts.globalVault.dlpFirewall;
    this.diagnostics = opts.diagnostics;
    this.redirectBaseUrl = (opts.redirectBaseUrl ?? 'http://127.0.0.1:4173').trim().replace(/\/+$/, '');
    assertSafeOAuthUrl(this.redirectBaseUrl, 'OAuth redirectBaseUrl', { loopbackOnly: true });
    this.fetchFn = opts.fetchFn ?? fetch;
    this.pendingTtlMs = opts.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS;
  }

  setRedirectBaseUrl(baseUrl: string): void {
    const trimmed = baseUrl?.trim().replace(/\/+$/, '');
    if (!trimmed) return;
    assertSafeOAuthUrl(trimmed, 'OAuth redirectBaseUrl', { loopbackOnly: true });
    this.redirectBaseUrl = trimmed;
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [k, v] of this.pendingFlows) if (now > v.expiresAt) this.pendingFlows.delete(k);
  }

  async startOAuth(
    server: McpOAuthServerTarget,
    opts?: { workspaceId?: string; poolKey?: string; redirectBaseUrl?: string; onConnected?: () => Promise<void> | void; fetchFn?: typeof fetch },
  ): Promise<McpOAuthStartResult> {
    this.pruneExpired();
    const meta = await discoverOAuthMetadata(server.url, server.oauth, opts?.fetchFn ?? this.fetchFn);
    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
    const state = randomBytes(24).toString('base64url');
    const poolKey = opts?.poolKey ?? resolveOAuthPoolKey(server.scope, server.perWorkspace, opts?.workspaceId);
    const tokenKey = buildOAuthTokenKey(server.serverId, poolKey);
    const base = (opts?.redirectBaseUrl || this.redirectBaseUrl).trim().replace(/\/+$/, '');
    assertSafeOAuthUrl(base, 'OAuth redirectBaseUrl', { loopbackOnly: true });
    const redirectUri = server.oauth?.redirectUri?.trim() || `${base}/api/mcp/oauth/callback`;
    assertSafeOAuthUrl(redirectUri, 'OAuth redirectUri', { loopbackOnly: true });
    const clientId = server.oauth?.clientId?.trim() || 'matrix-desktop';
    const expiresAtMs = Date.now() + this.pendingTtlMs;
    this.pendingFlows.set(state, {
      state, serverId: server.serverId, tokenKey, poolKey, workspaceId: poolKey === 'global' ? undefined : poolKey,
      codeVerifier, tokenEndpoint: meta.tokenEndpoint, redirectUri, clientId, expiresAt: expiresAtMs, onConnected: opts?.onConnected,
    });
    const url = new URL(meta.authorizationEndpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('state', state);
    const scopes = server.oauth?.scopes?.filter(Boolean);
    if (scopes && scopes.length > 0) url.searchParams.set('scope', scopes.join(' '));
    return { ok: true, serverId: server.serverId, authorizationUrl: url.toString(), state, redirectUri, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  private saveTokenResponse(
    meta: { tokenKey: string; serverId: string; poolKey: string },
    d: Record<string, unknown>,
    fallback?: { refreshToken?: string; tokenType?: string; expiresAt?: string; scope?: string },
  ): McpOAuthStatus {
    const expiresIn = typeof d.expires_in === 'number' && Number.isFinite(d.expires_in) ? d.expires_in : undefined;
    return this.store.saveTokens({
      tokenKey: meta.tokenKey, serverId: meta.serverId, workspaceId: meta.poolKey === 'global' ? undefined : meta.poolKey,
      accessToken: String(d.access_token),
      refreshToken: typeof d.refresh_token === 'string' ? d.refresh_token : fallback?.refreshToken,
      tokenType: typeof d.token_type === 'string' ? d.token_type : (fallback?.tokenType ?? 'Bearer'),
      expiresAt: expiresIn !== undefined ? new Date(Date.now() + expiresIn * 1000).toISOString() : fallback?.expiresAt,
      scope: typeof d.scope === 'string' ? d.scope : fallback?.scope,
    });
  }

  async handleCallback(url: URL, fetchImpl = this.fetchFn): Promise<McpOAuthCallbackResult> {
    const state = url.searchParams.get('state')?.trim() || '';
    const pending = state ? this.pendingFlows.get(state) : undefined;
    if (state) this.pendingFlows.delete(state);
    this.pruneExpired();
    if (!state || !pending) return { ok: false, status: 400, error: 'Invalid or already-used OAuth state.' };
    if (Date.now() > pending.expiresAt) return { ok: false, status: 400, serverId: pending.serverId, error: 'OAuth state expired.' };
    const errParam = url.searchParams.get('error')?.trim();
    if (errParam) return { ok: false, status: 400, serverId: pending.serverId, error: this.dlpFirewall.scrub(url.searchParams.get('error_description')?.trim() || errParam).sanitizedText };
    const code = url.searchParams.get('code')?.trim() || '';
    if (!code) return { ok: false, status: 400, serverId: pending.serverId, error: 'Missing OAuth authorization code.' };

    const exchanged = await postOAuthTokenEndpoint(pending.tokenEndpoint, {
      grant_type: 'authorization_code', code, redirect_uri: pending.redirectUri, client_id: pending.clientId, code_verifier: pending.codeVerifier,
    }, this.dlpFirewall, fetchImpl);
    if (!exchanged.ok) {
      this.diagnostics?.recordStatus(pending.poolKey, pending.serverId, { status: 'auth_required', lastError: exchanged.error ?? 'OAuth token exchange failed.' });
      return { ok: false, status: 400, serverId: pending.serverId, error: exchanged.error ?? 'OAuth token exchange failed.' };
    }
    const saved = this.saveTokenResponse(pending, exchanged.data);
    await pending.onConnected?.();
    this.diagnostics?.recordStatus(pending.poolKey, pending.serverId, { status: 'connected', lastError: null });
    return { ok: true, status: 200, serverId: pending.serverId, scope: saved.scope };
  }

  async getValidAccessToken(server: McpOAuthServerTarget, opts?: { workspaceId?: string; poolKey?: string; forceRefresh?: boolean; fetchFn?: typeof fetch }): Promise<string | null> {
    const poolKey = opts?.poolKey ?? resolveOAuthPoolKey(server.scope, server.perWorkspace, opts?.workspaceId);
    const tokenKey = buildOAuthTokenKey(server.serverId, poolKey);
    const tokens = await this.store.getTokens(tokenKey);
    if (!tokens) return null;
    const nearExpiry = Boolean(tokens.expiresAt && Date.parse(tokens.expiresAt) - Date.now() <= REFRESH_MARGIN_MS);
    if (!opts?.forceRefresh && !nearExpiry) return tokens.accessToken;
    const active = this.refreshInFlight.get(tokenKey);
    if (active) return active;

    const job = (async (): Promise<string | null> => {
      if (!tokens.refreshToken) { this.diagnostics?.recordStatus(poolKey, server.serverId, { status: 'auth_required', lastError: 'OAuth token expired and no refresh_token is available.' }); return null; }
      try {
        const meta = await discoverOAuthMetadata(server.url, server.oauth, opts?.fetchFn ?? this.fetchFn);
        const res = await postOAuthTokenEndpoint(meta.tokenEndpoint, {
          grant_type: 'refresh_token', refresh_token: tokens.refreshToken, client_id: server.oauth?.clientId?.trim() || 'matrix-desktop',
        }, this.dlpFirewall, opts?.fetchFn ?? this.fetchFn);
        if (!res.ok) { this.diagnostics?.recordStatus(poolKey, server.serverId, { status: 'auth_required', lastError: res.error ?? 'OAuth refresh failed (401).' }); return null; }
        this.saveTokenResponse({ tokenKey, serverId: server.serverId, poolKey }, res.data, tokens);
        return String(res.data.access_token);
      } catch (err) {
        this.diagnostics?.recordStatus(poolKey, server.serverId, { status: 'auth_required', lastError: this.dlpFirewall.scrub(err instanceof Error ? err.message : String(err)).sanitizedText });
        return null;
      }
    })();
    this.refreshInFlight.set(tokenKey, job);
    try { return await job; } finally { this.refreshInFlight.delete(tokenKey); }
  }

  /** Executes an HTTP MCP operation with Bearer injection and one-shot 401 refresh recovery. */
  async executeWithToken<T>(server: McpOAuthServerTarget, opts: { poolKey?: string; onUnauthorized?: () => Promise<void> | void }, fn: (token: string | null) => Promise<T>): Promise<T> {
    const token = await this.getValidAccessToken(server, { poolKey: opts.poolKey });
    try { return await fn(token); } catch (err) {
      if (isHttp401Error(err) && token) {
        await opts.onUnauthorized?.();
        const refreshed = await this.getValidAccessToken(server, { poolKey: opts.poolKey, forceRefresh: true });
        if (refreshed && refreshed !== token) return await fn(refreshed);
      }
      throw err;
    }
  }

  getStatus(server: Pick<McpOAuthServerTarget, 'serverId' | 'scope' | 'perWorkspace'>, opts?: { workspaceId?: string; poolKey?: string }): Promise<McpOAuthStatus> {
    const poolKey = opts?.poolKey ?? resolveOAuthPoolKey(server.scope, server.perWorkspace, opts?.workspaceId);
    return this.store.getStatus(buildOAuthTokenKey(server.serverId, poolKey), server.serverId);
  }

  async disconnect(server: Pick<McpOAuthServerTarget, 'serverId' | 'scope' | 'perWorkspace'>, opts?: { workspaceId?: string; poolKey?: string; closeHttpSession?: () => Promise<void> | void }): Promise<McpOAuthDisconnectResult> {
    const poolKey = opts?.poolKey ?? resolveOAuthPoolKey(server.scope, server.perWorkspace, opts?.workspaceId);
    const disconnected = this.store.deleteTokens(buildOAuthTokenKey(server.serverId, poolKey));
    await opts?.closeHttpSession?.();
    this.diagnostics?.recordStatus(poolKey, server.serverId, { status: 'stopped', sessionId: null, lastError: null });
    return { ok: true, serverId: server.serverId, disconnected };
  }
}
