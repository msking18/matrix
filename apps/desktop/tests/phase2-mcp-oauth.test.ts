/**
 * @fileoverview Phase 2 Task 4 tests: OAuth 2.1 + S256 PKCE loopback flow, unauthenticated
 * `/api/mcp/oauth/callback` strict-CSP HTML & single-use/TTL state, VaultEnclave token sealing,
 * automatic refresh_token renewal, 401 -> auth_required diagnostics, and disconnectOAuth cleanup.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlPlaneServer } from '../src/server/http/control-plane-server.ts';
import { handleMcpOAuthRoute } from '../src/server/http/mcp-oauth-route.ts';
import { openGlobalRegistry } from '../src/server/workspace/bootstrap-helpers.ts';
import { McpOAuthService } from '../src/server/customizations/mcp-oauth-service.ts';

const safeRm = (d: string) => { try { rmSync(d, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch { /* ignore */ } };
const readBody = (req: IncomingMessage): Promise<string> => new Promise((r) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => r(b)); });

interface MockOAuthState {
  validAccessTokens: Set<string>; validRefreshTokens: Set<string>;
  codes: Map<string, { challenge: string; redirectUri: string }>;
  tokenGrants: string[]; nextExpiresIn: number; deletedSids: string[];
}

async function startMockOAuthAndMcp(state: MockOAuthState) {
  let seq = 0, activeSid = '';
  const oauthSrv = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (u.pathname === '/.well-known/oauth-authorization-server') {
      const origin = `http://127.0.0.1:${(oauthSrv.address() as { port: number }).port}`;
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`,
        response_types_supported: ['code'], code_challenge_methods_supported: ['S256'],
      })); return;
    }
    if (u.pathname === '/authorize') {
      const code = `auth-code-${++seq}`;
      state.codes.set(code, { challenge: u.searchParams.get('code_challenge') ?? '', redirectUri: u.searchParams.get('redirect_uri') ?? '' });
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ code, state: u.searchParams.get('state') })); return;
    }
    if (u.pathname === '/token' && req.method === 'POST') {
      const params = new URLSearchParams(await readBody(req)), grant = params.get('grant_type') ?? '';
      state.tokenGrants.push(grant);
      if (grant === 'authorization_code') {
        const entry = state.codes.get(params.get('code') ?? ''), verifier = params.get('code_verifier') ?? '';
        const computed = createHash('sha256').update(verifier, 'ascii').digest('base64url');
        if (!entry || entry.challenge !== computed || entry.redirectUri !== params.get('redirect_uri')) {
          res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'invalid_grant' })); return;
        }
        state.codes.delete(params.get('code') ?? '');
        const access = `tok_access_${++seq}_secret`, refresh = `tok_refresh_${seq}_secret`;
        state.validAccessTokens.add(access); state.validRefreshTokens.add(refresh);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: state.nextExpiresIn, scope: 'mcp:read',
        })); return;
      }
      if (grant === 'refresh_token') {
        const rt = params.get('refresh_token') ?? '';
        if (!state.validRefreshTokens.has(rt)) { res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'invalid_grant' })); return; }
        const access = `tok_access_${++seq}_refreshed`, refresh = `tok_refresh_${seq}_rotated`;
        state.validAccessTokens.add(access); state.validRefreshTokens.delete(rt); state.validRefreshTokens.add(refresh);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: 3600, scope: 'mcp:read',
        })); return;
      }
    }
    res.writeHead(404).end();
  });

  const mcpSrv = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const oauthPort = (oauthSrv.address() as { port: number }).port, mcpOrigin = `http://127.0.0.1:${(mcpSrv.address() as { port: number }).port}`;
    if (u.pathname === '/.well-known/oauth-protected-resource') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ resource: `${mcpOrigin}/mcp`, authorization_servers: [`http://127.0.0.1:${oauthPort}`] })); return;
    }
    if (req.method === 'DELETE') {
      const sid = String(req.headers['mcp-session-id'] || ''); state.deletedSids.push(sid);
      if (sid === activeSid) activeSid = ''; res.writeHead(204).end(); return;
    }
    const auth = String(req.headers.authorization || ''), bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!bearer || !state.validAccessTokens.has(bearer)) {
      res.writeHead(401, { 'Content-Type': 'application/json', 'WWW-Authenticate': `Bearer realm="mock-mcp", resource_metadata="${mcpOrigin}/.well-known/oauth-protected-resource"` }).end(JSON.stringify({ error: 'unauthorized' })); return;
    }
    const msg = JSON.parse(await readBody(req));
    if (msg.method === 'initialize') {
      activeSid = `oauth-sess-${++seq}`;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': activeSid }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'oauth-mcp', version: '1.0' } } })); return;
    }
    if (msg.method === 'notifications/initialized') { res.writeHead(202).end(); return; }
    if (msg.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': activeSid }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'whoami', description: 'Who am I', inputSchema: { type: 'object', properties: {} } }] } })); return;
    }
    if (msg.method === 'tools/call') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': activeSid }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `authed:${bearer.slice(0, 12)}` }] } }));
    }
  });

  await new Promise<void>((r) => oauthSrv.listen(0, '127.0.0.1', () => r()));
  await new Promise<void>((r) => mcpSrv.listen(0, '127.0.0.1', () => r()));
  return {
    mcpUrl: `http://127.0.0.1:${(mcpSrv.address() as { port: number }).port}/mcp`,
    close: async () => { await new Promise<void>((r) => oauthSrv.close(() => r())); await new Promise<void>((r) => mcpSrv.close(() => r())); },
  };
}

test('OAuth 2.1 + S256 PKCE flow, single-use state callback, encrypted storage, auto-refresh, 401 auth_required, and disconnect', async () => {
  const root = mkdtempSync(join(tmpdir(), 'matrix-p2-oauth-'));
  const state: MockOAuthState = { validAccessTokens: new Set(), validRefreshTokens: new Set(), codes: new Map(), tokenGrants: [], nextExpiresIn: 10, deletedSids: [] };
  const mock = await startMockOAuthAndMcp(state);
  const cp = new ControlPlaneServer({
    workspaceDir: join(root, 'ws'), dbPath: join(root, 'ws', '.matrix', 'matrix.db'),
    globalDbPath: join(root, 'global.db'), mcpGlobalPath: join(root, 'global-mcp.json'), masterPassphrase: 'oauth-test-passphrase', port: 0,
  });
  try {
    const addr = await cp.start(), plane = cp.getControlPlane()!;
    await plane.router.handle('mcp:upsertServer', { scope: 'global', serverId: 'remote-oauth', transport: 'streamable-http', mode: 'lazy', url: mock.mcpUrl });
    const unauthRes = await plane.router.handle('mcp:callTool', { serverId: 'remote-oauth', toolName: 'whoami' });
    assert.equal(unauthRes.ok, false);
    assert.equal((await plane.router.handle('mcp:getDiagnostics', { serverId: 'remote-oauth' })).diagnostics[0]?.status, 'auth_required');
    const started = await plane.router.handle('mcp:startOAuth', { serverId: 'remote-oauth' });
    const authUrl = new URL(started.authorizationUrl);
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.ok((authUrl.searchParams.get('code_challenge') ?? '').length >= 43);
    assert.ok((authUrl.searchParams.get('state') ?? '').length >= 24);
    assert.equal(authUrl.searchParams.get('redirect_uri'), `http://127.0.0.1:${addr.port}/api/mcp/oauth/callback`);
    const idpRes = await (await fetch(authUrl)).json() as { code: string; state: string };
    const cbUrl = `${addr.url}/api/mcp/oauth/callback?code=${encodeURIComponent(idpRes.code)}&state=${encodeURIComponent(idpRes.state)}`;
    const cbRes = await fetch(cbUrl), cbHtml = await cbRes.text();
    assert.equal(cbRes.status, 200);
    assert.equal(cbRes.headers.get('content-security-policy'), "default-src 'none'; style-src 'unsafe-inline'");
    assert.equal(cbHtml.includes('tok_access_'), false); assert.equal(cbHtml.includes('tok_refresh_'), false);
    const row = plane.vaultDb.raw.prepare('SELECT token_key, encrypted_tokens FROM mcp_oauth_tokens WHERE server_id = ?').get('remote-oauth') as { token_key: string; encrypted_tokens: Uint8Array };
    assert.equal(row.token_key, 'global::remote-oauth');
    assert.equal(Buffer.from(row.encrypted_tokens).toString('utf8').includes('tok_access_'), false);
    assert.equal((await plane.router.handle('mcp:getOAuthStatus', { serverId: 'remote-oauth' })).connected, true);
    assert.equal((await fetch(cbUrl)).status, 400);
    assert.equal((await fetch(`${addr.url}/api/mcp/oauth/callback?code=x&state=unknown-nonce`)).status, 400);
    const spoofRes = await fetch(`${addr.url}/api/mcp/oauth/callback?error=access_denied&error_description=spoofed`);
    const spoofHtml = await spoofRes.text();
    assert.equal(spoofRes.status, 400);
    assert.ok(spoofHtml.includes('Invalid or already-used OAuth state.') && !spoofHtml.includes('spoofed'));
    const firstAccess = [...state.validAccessTokens][0];
    state.validAccessTokens.delete(firstAccess);
    const callRes = await plane.router.handle('mcp:callTool', { serverId: 'remote-oauth', toolName: 'whoami' });
    assert.equal(callRes.ok, true);
    assert.ok(state.tokenGrants.includes('refresh_token'));
    assert.match(callRes.text, /^authed:tok_access_/);
    state.validAccessTokens.clear(); state.validRefreshTokens.clear();
    const expiredCall = await plane.router.handle('mcp:callTool', { serverId: 'remote-oauth', toolName: 'whoami' });
    assert.equal(expiredCall.ok, false);
    assert.equal((await plane.router.handle('mcp:getDiagnostics', { serverId: 'remote-oauth' })).diagnostics[0]?.status, 'auth_required');
    const disc = await plane.router.handle('mcp:disconnectOAuth', { serverId: 'remote-oauth' });
    assert.equal(disc.disconnected, true);
    assert.equal((plane.vaultDb.raw.prepare('SELECT COUNT(*) AS c FROM mcp_oauth_tokens WHERE server_id = ?').get('remote-oauth') as { c: number }).c, 0);
    assert.equal((await plane.router.handle('mcp:getOAuthStatus', { serverId: 'remote-oauth' })).connected, false);
    assert.ok(state.deletedSids.length >= 1);
  } finally { await cp.stop(); await mock.close(); safeRm(root); }
});

test('Expired state, SSRF/loopback URL checks, 302 redirect blocking, and route error scrubbing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'matrix-p2-oauth-sec-'));
  const gReg = openGlobalRegistry({ globalDbPath: join(root, 'global.db'), masterPassphrase: 'sec-pass' }, null);
  const redirSrv = createServer((_req, res) => { res.writeHead(302, { Location: 'http://169.254.169.254/latest' }).end(); });
  await new Promise<void>((r) => redirSrv.listen(0, '127.0.0.1', () => r()));
  const redirOrigin = `http://127.0.0.1:${(redirSrv.address() as { port: number }).port}`;
  try {
    const ttlOauth = new McpOAuthService({ globalVault: gReg.vault, pendingTtlMs: 15 });
    const ttlStart = await ttlOauth.startOAuth({
      serverId: 'ttl-srv', scope: 'global', url: 'https://mcp.example.com/mcp',
      oauth: { authorizationUrl: 'https://auth.example.com/authorize', tokenUrl: 'https://auth.example.com/token' },
    });
    await new Promise((r) => setTimeout(r, 30));
    const ttlRes = await ttlOauth.handleCallback(new URL(`http://127.0.0.1:4173/api/mcp/oauth/callback?code=c1&state=${encodeURIComponent(ttlStart.state)}`));
    assert.equal(ttlRes.ok, false); assert.equal(ttlRes.status, 400); assert.match(ttlRes.error ?? '', /expired|invalid/i);

    const oauth = new McpOAuthService({ globalVault: gReg.vault });
    await assert.rejects(() => oauth.startOAuth({ serverId: 's1', scope: 'global', url: 'https://mcp.example.com/mcp', oauth: { authorizationUrl: 'http://169.254.169.254/auth', tokenUrl: 'https://auth.example.com/token' } }), /https:\/\/ or loopback/i);
    await assert.rejects(() => oauth.startOAuth({ serverId: 's2', scope: 'global', url: 'https://mcp.example.com/mcp', oauth: { authorizationUrl: 'https://auth.example.com/auth', tokenUrl: 'https://auth.example.com/token', redirectUri: 'https://evil.example.com/cb' } }), /loopback/i);
    const prBadFetch = (async () => new Response(JSON.stringify({ authorization_servers: ['http://169.254.169.254'] }), { status: 200 })) as typeof fetch;
    await assert.rejects(() => oauth.startOAuth({ serverId: 's3', scope: 'global', url: 'https://mcp.example.com/mcp' }, { fetchFn: prBadFetch }), /https:\/\/ or loopback/i);
    const asBadFetch = (async () => new Response(JSON.stringify({ authorization_endpoint: 'http://169.254.169.254/auth', token_endpoint: 'https://auth.example.com/token' }), { status: 200 })) as typeof fetch;
    await assert.rejects(() => oauth.startOAuth({ serverId: 's4', scope: 'global', url: 'https://mcp.example.com/mcp' }, { fetchFn: asBadFetch }), /https:\/\/ or loopback/i);
    await assert.rejects(() => oauth.startOAuth({ serverId: 's5', scope: 'global', url: `${redirOrigin}/mcp` }), /discovery failed/i);
    const started = await oauth.startOAuth({ serverId: 's6', scope: 'global', url: 'https://mcp.example.com/mcp', oauth: { authorizationUrl: 'https://auth.example.com/auth', tokenUrl: `${redirOrigin}/token` } });
    await assert.rejects(() => oauth.handleCallback(new URL(`http://127.0.0.1:4173/api/mcp/oauth/callback?code=c1&state=${encodeURIComponent(started.state)}`)));
    let body = '', status = 0;
    const mockRes = { writeHead(s: number) { status = s; return this; }, end(b: string) { body = b; } } as unknown as ServerResponse;
    await handleMcpOAuthRoute({ method: 'GET' } as IncomingMessage, mockRes, new URL('http://127.0.0.1:4173/api/mcp/oauth/callback'), { handleCallback: async () => { throw new Error('SECRET_INTERNAL_TRACE'); } } as unknown as McpOAuthService);
    assert.equal(status, 400); assert.ok(body.includes('OAuth callback failed.') && !body.includes('SECRET_INTERNAL_TRACE'));
  } finally {
    await new Promise<void>((r) => redirSrv.close(() => r()));
    gReg.close(); safeRm(root);
  }
});
