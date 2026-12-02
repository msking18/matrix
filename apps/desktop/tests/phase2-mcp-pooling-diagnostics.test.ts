/**
 * @fileoverview Phase 2 Task 3 tests: scope-aware daemon/workspace MCP pooling,
 * persistent Streamable HTTP Mcp-Session-Id + 404 recovery + DELETE teardown,
 * DLP-scrubbed 200-entry diagnostics ring buffer, IPC handlers, and mcp.status events.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DaemonEventBus } from '../src/server/daemon/daemon-event-bus.ts';
import { openGlobalRegistry } from '../src/server/workspace/bootstrap-helpers.ts';
import { WorkspaceRuntimePool } from '../src/server/workspace/workspace-runtime-pool.ts';
import { McpRegistryService } from '../src/server/customizations/mcp-registry-service.ts';
import { McpSessionPool } from '../src/server/customizations/mcp-session-pool.helper.ts';
import { McpHttpSessionPool } from '../src/server/customizations/mcp-http-pool.helper.ts';
import { McpDiagnosticsService } from '../src/server/customizations/mcp-diagnostics.helper.ts';
import { McpPoolRouter } from '../src/server/customizations/mcp-pool-routing.helper.ts';
import { createMcpIpcHandlers } from '../src/server/ipc/mcp-ipc-handlers.ts';
import { WorkspaceRuntime } from '../src/server/workspace/workspace-runtime.ts';

const safeRm = (d: string) => { try { rmSync(d, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch { /* ignore */ } };
const readBody = (req: IncomingMessage): Promise<string> => new Promise((r) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => r(b)); });

function writeMockStdioServer(dir: string): string {
  const file = join(dir, 'stdio-diag-mcp.mjs');
  writeFileSync(file, `
    import readline from 'node:readline';
    let count = 0;
    readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
      if (!line.trim()) return;
      const m = JSON.parse(line);
      if (m.method === 'initialize') {
        if (process.env.EMIT_SECRET_STDERR) for (let i = 1; i <= 210; i++) process.stderr.write('line-' + i + ' secret=' + process.env.EMIT_SECRET_STDERR + '\\n');
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1.0' } } }) + '\\n');
      } else if (m.method === 'tools/list') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');
      } else if (m.method === 'tools/call') {
        count += 1;
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: JSON.stringify({ pid: process.pid, count }) }] } }) + '\\n');
      }
    });
  `, 'utf8');
  return file;
}

test('1. WorkspaceRuntimePool shares global stdio MCP server across workspaces and disposes workspace/perWorkspace servers on close', async () => {
  const root = mkdtempSync(join(tmpdir(), 'matrix-p2-pool-'));
  const globalRegistry = openGlobalRegistry({ globalDbPath: join(root, 'global.db'), masterPassphrase: 'test-passphrase-pool' }, null);
  const eventBus = new DaemonEventBus();
  const diagnostics = new McpDiagnosticsService({ eventBus, dlpFirewall: globalRegistry.vault.dlpFirewall });
  const globalMcpPool = new McpSessionPool(undefined, { poolKey: 'global', diagnostics });
  const globalMcpHttpPool = new McpHttpSessionPool({ diagnostics });
  const pool = new WorkspaceRuntimePool({
    globalRegistry, eventBus,
    runtimeOptions: { mcpGlobalPath: join(root, 'global-mcp.json'), globalMcpPool, globalMcpHttpPool, mcpDiagnostics: diagnostics },
  });
  try {
    const script = writeMockStdioServer(root);
    const oA = pool.open(join(root, 'wsA')), oB = pool.open(join(root, 'wsB'));
    oA.runtime.mcpRegistry.upsertServer({ scope: 'global', serverId: 'g-shared', transport: 'stdio', mode: 'lazy', command: process.execPath, args: [script] });
    oA.runtime.mcpRegistry.upsertServer({ scope: 'global', perWorkspace: true, serverId: 'g-perws', transport: 'stdio', mode: 'lazy', command: process.execPath, args: [script] });
    oA.runtime.mcpRegistry.upsertServer({ scope: 'workspace', serverId: 'ws-only', transport: 'stdio', mode: 'lazy', command: process.execPath, args: [script] });

    const gA = JSON.parse((await oA.runtime.mcpRegistry.callTool('g-shared', 'ping', {})).text);
    const gB = JSON.parse((await oB.runtime.mcpRegistry.callTool('g-shared', 'ping', {})).text);
    assert.equal(gA.pid, gB.pid); assert.deepEqual([gA.count, gB.count], [1, 2]);
    const pwA = JSON.parse((await oA.runtime.mcpRegistry.callTool('g-perws', 'ping', {})).text);
    const pwB = JSON.parse((await oB.runtime.mcpRegistry.callTool('g-perws', 'ping', {})).text);
    assert.notEqual(pwA.pid, pwB.pid);
    globalRegistry.vault.secrets.setWorkspaceTrusted(oA.runtime.workspaceDir, true);
    assert.equal(JSON.parse((await oA.runtime.mcpRegistry.callTool('ws-only', 'ping', {})).text).count, 1);

    assert.equal(pool.closeWorkspace(oA.workspaceId), true);
    const gB2 = JSON.parse((await oB.runtime.mcpRegistry.callTool('g-shared', 'ping', {})).text);
    assert.equal(gB2.pid, gA.pid); assert.equal(gB2.count, 3);
    assert.equal(diagnostics.getEntry('global', 'g-shared')?.status, 'connected');
    assert.equal(diagnostics.getEntry(oA.workspaceId, 'ws-only')?.status, 'stopped');
    assert.equal(diagnostics.getEntry(oA.workspaceId, 'g-perws')?.status, 'stopped');
  } finally { pool.closeAll(); globalMcpPool.shutdown(); await globalMcpHttpPool.dispose(); globalRegistry.close(); safeRm(root); }
});

test('2. Persistent Streamable HTTP pool deduplicates init, reuses Mcp-Session-Id, recovers from 404 once, and sends DELETE', async () => {
  const root = mkdtempSync(join(tmpdir(), 'matrix-p2-http-'));
  let seq = 0, activeSid = '', expireNext = false;
  const initCalls: string[] = [], toolSids: string[] = [], deletedSids: string[] = [];
  const srv = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const sid = String(req.headers['mcp-session-id'] || '');
    if (req.method === 'DELETE') { deletedSids.push(sid); if (sid === activeSid) activeSid = ''; res.writeHead(204).end(); return; }
    const msg = JSON.parse(await readBody(req));
    if (msg.method === 'initialize') {
      seq += 1; activeSid = `sess-${seq === 1 ? '123' : seq === 2 ? '456' : '789'}`; initCalls.push(activeSid);
      await new Promise((r) => setTimeout(r, 15));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': activeSid }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'http-mock', version: '1.0' } } }));
      return;
    }
    if (expireNext || !activeSid || sid !== activeSid) { expireNext = false; res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'expired' })); return; }
    if (msg.method === 'notifications/initialized') { res.writeHead(202).end(); return; }
    if (msg.method === 'tools/list') { res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': activeSid }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: {} } }] } })); return; }
    if (msg.method === 'tools/call') { toolSids.push(sid); res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': activeSid }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `sid:${sid}` }] } })); }
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}/mcp`;
  const httpPool = new McpHttpSessionPool();
  const reg = new McpRegistryService(root, { mcpGlobalPath: join(root, 'global-mcp.json'), globalHttpPool: httpPool });
  try {
    reg.upsertServer({ scope: 'global', serverId: 'http-srv', transport: 'streamable-http', mode: 'lazy', url: baseUrl });
    const [c1, c2] = await Promise.all([reg.callTool('http-srv', 'echo', {}), reg.callTool('http-srv', 'echo', {})]);
    await reg.inspectServer('http-srv');
    assert.equal(c1.text, 'sid:sess-123'); assert.equal(c2.text, 'sid:sess-123'); assert.deepEqual(initCalls, ['sess-123']);

    expireNext = true;
    const c3 = await reg.callTool('http-srv', 'echo', {});
    assert.equal(c3.text, 'sid:sess-456'); assert.deepEqual(initCalls, ['sess-123', 'sess-456']);
    await reg.restartServer('http-srv');
    assert.deepEqual(deletedSids, ['sess-456']);

    const regWs = new McpRegistryService(root, { mcpGlobalPath: join(root, 'global-mcp.json'), workspaceId: 'ws-http' });
    regWs.upsertServer({ scope: 'workspace', serverId: 'http-ws', transport: 'streamable-http', mode: 'lazy', url: baseUrl });
    assert.equal((await regWs.callTool('http-ws', 'echo', {})).text, 'sid:sess-789');
    regWs.dispose(); await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(deletedSids, ['sess-456', 'sess-789']);
    assert.deepEqual(toolSids, ['sess-123', 'sess-123', 'sess-456', 'sess-789']);
  } finally { reg.dispose(); await httpPool.dispose(); await new Promise<void>((r) => srv.close(() => r())); safeRm(root); }
});

test('3. DLP scrubs stderr into 200-entry ring buffer, IPC handlers work end-to-end, and mcp.status events fire', async () => {
  const root = mkdtempSync(join(tmpdir(), 'matrix-p2-diag-'));
  const globalRegistry = openGlobalRegistry({ globalDbPath: join(root, 'global.db'), masterPassphrase: 'test-passphrase-diag' }, null);
  const eventBus = new DaemonEventBus(), statuses: string[] = [];
  const unsub = eventBus.subscribe(['mcp.status'], (e) => statuses.push(String(e.payload.status)));
  const diagnostics = new McpDiagnosticsService({ eventBus, dlpFirewall: globalRegistry.vault.dlpFirewall });
  const globalMcpPool = new McpSessionPool(undefined, { poolKey: 'global', diagnostics }), globalMcpHttpPool = new McpHttpSessionPool({ diagnostics });
  const pool = new WorkspaceRuntimePool({
    globalRegistry, eventBus,
    runtimeOptions: { mcpGlobalPath: join(root, 'global-mcp.json'), globalMcpPool, globalMcpHttpPool, mcpDiagnostics: diagnostics },
  });
  try {
    const secretVal = 'matrix_vault_secret_token_alpha_998877';
    globalRegistry.vault.secrets.setSecret('STDERR_TOK', secretVal);
    const { runtime } = pool.open(join(root, 'ws')), script = writeMockStdioServer(root);
    runtime.mcpRegistry.upsertServer({ scope: 'global', serverId: 'diag-ok', transport: 'stdio', mode: 'lazy', command: process.execPath, args: [script], env: { EMIT_SECRET_STDERR: '${vault:STDERR_TOK}' } });
    runtime.mcpRegistry.upsertServer({ scope: 'global', serverId: 'diag-bad', transport: 'stdio', mode: 'lazy', command: process.execPath, args: ['-e', 'process.stderr.write("boom\\n"); process.exit(1);'] });
    const ipc = createMcpIpcHandlers({ getRuntime: () => runtime, globalRegistry });
    await ipc['mcp:inspectServer']({ serverId: 'diag-ok' });
    const logsRes = await ipc['mcp:getLogs']({ serverId: 'diag-ok' });
    assert.equal(logsRes.logs.length, 200);
    assert.equal(logsRes.logs.some((l) => l.message.includes(secretVal)), false);
    assert.equal(logsRes.logs.some((l) => l.message.includes('[REDACTED_MATRIX_SECRET]')), true);

    assert.equal((await ipc['mcp:getDiagnostics']({ serverId: 'diag-ok' })).diagnostics[0]?.status, 'connected');
    await ipc['mcp:restartServer']({ serverId: 'diag-ok' });
    assert.equal((await ipc['mcp:getDiagnostics']({ serverId: 'diag-ok' })).diagnostics[0]?.status, 'stopped');
    await ipc['mcp:inspectServer']({ serverId: 'diag-bad' });
    assert.equal((await ipc['mcp:getDiagnostics']({ serverId: 'diag-bad' })).diagnostics[0]?.status, 'error');
    assert.ok(statuses.includes('connected') && statuses.includes('stopped') && statuses.includes('error'));
  } finally { unsub(); pool.closeAll(); globalMcpPool.shutdown(); await globalMcpHttpPool.dispose(); globalRegistry.close(); safeRm(root); }
});

test('4. dispose() during slow HTTP initialize sends DELETE & stays stopped; router & unbound close clean up', async () => {
  const deleted: string[] = [];
  const srv = createServer(async (req, res) => {
    if (req.method === 'DELETE') { deleted.push(String(req.headers['mcp-session-id'] || '')); res.writeHead(204).end(); return; }
    const msg = JSON.parse(await readBody(req));
    if (msg.method !== 'initialize') { res.writeHead(202).end(); return; }
    await new Promise((r) => setTimeout(r, 70));
    res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-slow' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {} } }));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const diagnostics = new McpDiagnosticsService(), httpPool = new McpHttpSessionPool({ diagnostics });
  try {
    const p = httpPool.run('ws-slow', 'slow-srv', { url: `http://127.0.0.1:${(srv.address() as { port: number }).port}/mcp`, timeoutMs: 2000 }, async () => 'ok');
    await new Promise((r) => setTimeout(r, 15));
    await httpPool.dispose();
    await assert.rejects(p, /disposed|closed/i);
    await new Promise((r) => setTimeout(r, 90));
    assert.deepEqual(deleted, ['sess-slow']);
    assert.equal(diagnostics.getEntry('ws-slow', 'slow-srv')?.status, 'stopped');

    const wsPool = new McpSessionPool(undefined, { poolKey: 'ws-1', diagnostics }), gStdio = new McpSessionPool(undefined, { poolKey: 'global', diagnostics });
    let shutdownCalls = 0; const origShutdown = wsPool.shutdown.bind(wsPool);
    wsPool.shutdown = () => { shutdownCalls += 1; origShutdown(); };
    const router = new McpPoolRouter({ workspacePoolKey: 'ws-1', pool: wsPool, httpPool, globalPool: gStdio, diagnostics });
    assert.equal(router.route({ scope: 'global', perWorkspace: false, transport: 'stdio' }).poolKey, 'global');
    assert.equal(router.route({ scope: 'global', perWorkspace: false, transport: 'streamable-http' }).poolKey, 'ws-1');
    router.disposeWorkspacePools(); gStdio.shutdown();
    assert.equal(shutdownCalls, 1);

    const unbound = new WorkspaceRuntime({ workspaceDir: null });
    let dispCalls = 0; const origDisp = unbound.mcpRegistry.dispose.bind(unbound.mcpRegistry);
    unbound.mcpRegistry.dispose = () => { dispCalls += 1; origDisp(); };
    unbound.close(); unbound.close();
    assert.equal(dispCalls, 1);
  } finally { await httpPool.dispose(); await new Promise<void>((r) => srv.close(() => r())); }
});
