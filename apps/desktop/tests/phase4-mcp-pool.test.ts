/**
 * @fileoverview Tests for persistent stdio MCP session pooling, `persistent: false` opt-out, and `dispose()`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpRegistryService } from '../src/server/customizations/mcp-registry-service.ts';

function writeStatefulServer(dir: string): string {
  const p = join(dir, 'stateful-mcp.mjs');
  writeFileSync(p, `
    import readline from 'node:readline';
    let count = 0;
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const req = JSON.parse(line);
      if (req.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'stateful', version: '1.0.0' } } }) + '\\n');
      } else if (req.method === 'tools/list') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'inc', description: 'Increment', inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');
      } else if (req.method === 'tools/call') {
        count += 1;
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: String(count) }] } }) + '\\n');
      }
    });
  `, 'utf8');
  return p;
}

test('McpRegistryService pools stdio sessions across callTool, respects persistent:false, and disposes cleanly', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'matrix-mcp-pool-'));
  try {
    const serverPath = writeStatefulServer(ws);
    const reg = new McpRegistryService(ws, { mcpGlobalPath: join(ws, 'global-mcp.json'), disableHostDiscovery: true });
    reg.upsertServer({
      serverId: 'stateful-stdio', scope: 'global', transport: 'stdio', mode: 'lazy',
      command: process.execPath, args: [serverPath],
      manualTools: [{ name: 'inc', description: 'Increment', parametersSchema: { type: 'object', properties: {} } }],
    });
    const r1 = await reg.callTool('stateful-stdio', 'inc', {});
    const r2 = await reg.callTool('stateful-stdio', 'inc', {});
    assert.equal(r1.ok, true);
    assert.equal(r1.text, '1');
    assert.equal(r2.ok, true);
    assert.equal(r2.text, '2');

    reg.dispose();
    const r3 = await reg.callTool('stateful-stdio', 'inc', {});
    assert.equal(r3.ok, true);
    assert.equal(r3.text, '1');
    reg.dispose();

    reg.upsertServer({
      serverId: 'oneshot-stdio', scope: 'global', transport: 'stdio', mode: 'lazy',
      command: process.execPath, args: [serverPath], persistent: false,
      manualTools: [{ name: 'inc', description: 'Increment', parametersSchema: { type: 'object', properties: {} } }],
    } as any);
    const o1 = await reg.callTool('oneshot-stdio', 'inc', {});
    const o2 = await reg.callTool('oneshot-stdio', 'inc', {});
    assert.equal(o1.text, '1');
    assert.equal(o2.text, '1');
  } finally {
    try { rmSync(ws, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch { /* ignore win lock */ }
  }
});
