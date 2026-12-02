/**
 * @fileoverview RFC 9728 / RFC 8414 OAuth 2.1 metadata discovery and form-encoded
 * token endpoint exchange helpers for {@link McpOAuthService}.
 */
import type { DlpSecretFirewall } from '../../../../../packages/security-vault/src/index.ts';
import type { McpOAuthConfig } from './mcp-registry.helper.ts';

export interface DiscoveredOAuthMetadata {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  scopesSupported?: string[];
}

export interface TokenEndpointResult {
  ok: boolean;
  status: number;
  data: Record<string, unknown>;
  error?: string;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** Validates OAuth URLs against scheme, embedded credentials, and SSRF/loopback rules. */
export function assertSafeOAuthUrl(rawUrl: string, label: string, opts?: { loopbackOnly?: boolean }): URL {
  let url: URL;
  try { url = new URL(rawUrl); } catch { throw new Error(`${label} must be a valid URL.`); }
  if (url.username || url.password) throw new Error(`${label} must not contain embedded credentials.`);
  const isHttp = url.protocol === 'http:';
  const isHttps = url.protocol === 'https:';
  const isLoopback = LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
  if (opts?.loopbackOnly) {
    if ((!isHttp && !isHttps) || !isLoopback) throw new Error(`${label} must use a loopback http(s):// URL.`);
    return url;
  }
  if (!isHttps && !(isHttp && isLoopback)) {
    throw new Error(`${label} must use https:// or loopback http://.`);
  }
  return url;
}

export const isHttp401Error = (err: unknown): boolean =>
  Boolean(err && typeof err === 'object' && (err as { status?: number }).status === 401)
  || /\b401\b|unauthorized/i.test(err instanceof Error ? err.message : String(err));

async function fetchJsonObject(url: string, fetchImpl: typeof fetch): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetchImpl(url, { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(8_000) });
    if (!res.ok) return null;
    const data = await res.json();
    return data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
  } catch { return null; }
}

/** Discovers OAuth 2.1 endpoints via `oauth-protected-resource` -> `oauth-authorization-server`, honoring explicit overrides. */
export async function discoverOAuthMetadata(
  serverUrl: string | undefined,
  explicit?: McpOAuthConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<DiscoveredOAuthMetadata> {
  let authorizationEndpoint = explicit?.authorizationUrl?.trim() || '';
  let tokenEndpoint = explicit?.tokenUrl?.trim() || '';
  let scopesSupported = explicit?.scopes;
  if (authorizationEndpoint) assertSafeOAuthUrl(authorizationEndpoint, 'OAuth authorizationEndpoint');
  if (tokenEndpoint) assertSafeOAuthUrl(tokenEndpoint, 'OAuth tokenEndpoint');
  if (authorizationEndpoint && tokenEndpoint) {
    if (serverUrl?.trim()) assertSafeOAuthUrl(serverUrl.trim(), 'MCP server URL');
    return { authorizationEndpoint, tokenEndpoint, scopesSupported };
  }
  if (!serverUrl?.trim()) {
    throw new Error('OAuth requires a valid HTTP/SSE MCP server URL or explicit oauth endpoints.');
  }

  const parsed = assertSafeOAuthUrl(serverUrl.trim(), 'MCP server URL');
  const prCandidates = parsed.pathname !== '/'
    ? [`${parsed.origin}/.well-known/oauth-protected-resource${parsed.pathname}`, `${parsed.origin}/.well-known/oauth-protected-resource`]
    : [`${parsed.origin}/.well-known/oauth-protected-resource`];
  let authBase = parsed.origin;
  for (const prUrl of prCandidates) {
    const pr = await fetchJsonObject(prUrl, fetchImpl);
    const list = Array.isArray(pr?.authorization_servers)
      ? pr.authorization_servers.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : [];
    if (list.length > 0) {
      for (const candidate of list) assertSafeOAuthUrl(candidate.trim(), 'OAuth authorization_servers URL');
      authBase = list[0].trim().replace(/\/+$/, '');
      break;
    }
  }

  const authUrl = assertSafeOAuthUrl(authBase, 'OAuth authorization server URL');
  const authPath = authUrl.pathname.replace(/\/+$/, '');
  const asCandidates = authPath
    ? [`${authUrl.origin}/.well-known/oauth-authorization-server${authPath}`, `${authBase}/.well-known/oauth-authorization-server`, `${authUrl.origin}/.well-known/oauth-authorization-server`]
    : [`${authUrl.origin}/.well-known/oauth-authorization-server`, `${authUrl.origin}/.well-known/openid-configuration`];
  for (const asUrl of asCandidates) {
    const meta = await fetchJsonObject(asUrl, fetchImpl);
    if (!meta) continue;
    if (!authorizationEndpoint && typeof meta.authorization_endpoint === 'string') authorizationEndpoint = meta.authorization_endpoint.trim();
    if (!tokenEndpoint && typeof meta.token_endpoint === 'string') tokenEndpoint = meta.token_endpoint.trim();
    if (!scopesSupported && Array.isArray(meta.scopes_supported)) {
      scopesSupported = meta.scopes_supported.filter((s): s is string => typeof s === 'string');
    }
    if (authorizationEndpoint && tokenEndpoint) break;
  }

  if (!authorizationEndpoint || !tokenEndpoint) throw new Error(`OAuth metadata discovery failed for "${serverUrl}".`);
  assertSafeOAuthUrl(authorizationEndpoint, 'OAuth authorizationEndpoint');
  assertSafeOAuthUrl(tokenEndpoint, 'OAuth tokenEndpoint');
  return { authorizationEndpoint, tokenEndpoint, scopesSupported };
}

/** Posts an `application/x-www-form-urlencoded` grant request to `tokenEndpoint` with DLP error scrubbing. */
export async function postOAuthTokenEndpoint(
  tokenEndpoint: string,
  bodyParams: Record<string, string>,
  dlpFirewall: DlpSecretFirewall,
  fetchImpl: typeof fetch = fetch,
): Promise<TokenEndpointResult> {
  assertSafeOAuthUrl(tokenEndpoint, 'OAuth tokenEndpoint');
  const res = await fetchImpl(tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(bodyParams).toString(),
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  const rawText = await res.text().catch(() => '');
  let data: Record<string, unknown> = {};
  try { const p = JSON.parse(rawText); if (p && typeof p === 'object' && !Array.isArray(p)) data = p as Record<string, unknown>; } catch { /* ignore */ }
  if (!res.ok || typeof data.access_token !== 'string' || !data.access_token) {
    const rawErr = typeof data.error_description === 'string' ? data.error_description
      : (typeof data.error === 'string' ? data.error : `OAuth token endpoint returned HTTP ${res.status}`);
    return { ok: false, status: res.status, data, error: dlpFirewall.scrub(rawErr).sanitizedText };
  }
  return { ok: true, status: res.status, data };
}
