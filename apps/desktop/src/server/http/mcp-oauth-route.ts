/**
 * @fileoverview Unauthenticated loopback `GET /api/mcp/oauth/callback` HTTP route
 * validating single-use PKCE state nonces and returning strict-CSP HTML with zero token leakage.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { McpOAuthService } from '../customizations/mcp-oauth-service.ts';

const STRICT_OAUTH_CSP = "default-src 'none'; style-src 'unsafe-inline'";

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sendOAuthHtml(res: ServerResponse, status: number, title: string, message: string): void {
  const safeTitle = escapeHtml(title);
  const safeMessage = escapeHtml(message);
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${safeTitle}</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; display: grid; place-items: center; min-height: 100vh; margin: 0; }
  main { max-width: 440px; padding: 28px; border-radius: 12px; background: #1e293b; border: 1px solid #334155; text-align: center; }
  h1 { margin: 0 0 10px; font-size: 18px; color: #f8fafc; }
  p { margin: 0; font-size: 14px; line-height: 1.5; color: #cbd5e1; }
</style>
</head>
<body>
<main>
  <h1>${safeTitle}</h1>
  <p>${safeMessage}</p>
</main>
</body>
</html>`;
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': STRICT_OAUTH_CSP,
  });
  res.end(html);
}

/** Handles `GET /api/mcp/oauth/callback` prior to daemon Bearer auth checks. */
export async function handleMcpOAuthRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  oauthService?: McpOAuthService,
): Promise<boolean> {
  if (url.pathname !== '/api/mcp/oauth/callback') return false;
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    sendOAuthHtml(res, 405, 'Method Not Allowed', 'Use GET for the OAuth loopback callback.');
    return true;
  }
  if (!oauthService) {
    sendOAuthHtml(res, 503, 'OAuth Unavailable', 'Matrix MCP OAuth service is not initialized.');
    return true;
  }
  try {
    const result = await oauthService.handleCallback(url);
    if (result.ok) {
      const label = result.serverId ? `MCP server "${result.serverId}"` : 'MCP server';
      sendOAuthHtml(res, 200, 'MCP OAuth Connected', `${label} is now authorized. You may close this tab and return to Matrix.`);
    } else {
      sendOAuthHtml(res, result.status || 400, 'MCP OAuth Failed', result.error || 'OAuth authorization failed.');
    }
  } catch (err) {
    sendOAuthHtml(res, 400, 'MCP OAuth Failed', err instanceof Error ? err.message : String(err));
  }
  return true;
}
