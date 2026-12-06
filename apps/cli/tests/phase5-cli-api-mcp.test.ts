/**
 * @fileoverview Tests for Phase 5 Task 8: `matrix mcp-serve`, `matrix tokens`, `matrix webhooks`, and daemon attach.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ControlPlaneServer } from '../../desktop/src/server/http/control-plane-server.ts';
import { runCliFromProcess } from '../src/bin.ts';

test('CLI supports tokens, webhooks, daemon-attached nodes, and mcp-serve stdio bridge', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-p5-cli-'));
  const wsDir = join(dir, 'ws-cli');
  const globalDir = join(dir, 'global');
  const srv = new ControlPlaneServer({
    workspaceDir: wsDir,
    globalDbPath: join(globalDir, 'global.db'),
    port: 0,
    masterPassphrase: 'test-passphrase-123',
  });

  try {
    const addr = await srv.start();
    const sessionTok = srv.getAuthToken();
    const env = { MATRIX_DAEMON_URL: addr.url, MATRIX_API_TOKEN: sessionTok };

    const out: string[] = [];
    const err: string[] = [];
    const code1 = await runCliFromProcess(['tokens', 'create', 'cli-tok', '--scopes', 'workspaces:read,tasks:read', '--json'], {
      cwd: wsDir, globalDir, env, stdout: (s) => out.push(s), stderr: (s) => err.push(s),
    });
    assert.equal(code1, 0, err.join(''));
    const created = JSON.parse(out.join('')) as { plaintextToken: string; record: { id: string } };
    assert.ok(created.plaintextToken.startsWith('mtx_tok_'));

    const out2: string[] = [];
    const code2 = await runCliFromProcess(['webhooks', 'create', 'ci-hook', '--direction', 'outbound', '--url', 'http://127.0.0.1:9876/wh', '--json'], {
      cwd: wsDir, globalDir, env, stdout: (s) => out2.push(s), stderr: (s) => err.push(s),
    });
    assert.equal(code2, 0);
    const wh = JSON.parse(out2.join('')) as { record: { id: string } };
    assert.ok(wh.record.id.startsWith('wh-'));

    // Test daemon-attached nodes vs --standalone
    const outNodes: string[] = [];
    const codeNodes = await runCliFromProcess(['nodes', '--json'], {
      cwd: wsDir, globalDir, env, stdout: (s) => outNodes.push(s), stderr: (s) => err.push(s),
    });
    assert.equal(codeNodes, 0);
    assert.ok(Array.isArray(JSON.parse(outNodes.join(''))));

    // Test mcp-serve stdio bridge
    const mcpOut: string[] = [];
    const rpcInput = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    ].join('\n');
    const codeMcp = await runCliFromProcess(['mcp-serve', '--url', addr.url, '--token', created.plaintextToken], {
      cwd: wsDir, globalDir, stdinText: rpcInput, stdout: (s) => mcpOut.push(s), stderr: (s) => err.push(s),
    });
    assert.equal(codeMcp, 0);
    const lines = mcpOut.join('').trim().split('\n').map((l) => JSON.parse(l) as { id: number; result: Record<string, unknown> });
    assert.equal(lines.length, 2);
    assert.equal((lines[0].result.serverInfo as { name: string }).name, 'matrix-platform-mcp');
    const tools = (lines[1].result.tools as Array<{ name: string }>).map((t) => t.name);
    assert.ok(tools.includes('matrix_list_workspaces'));
    assert.ok(!tools.includes('matrix_spawn_swarm'));
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
