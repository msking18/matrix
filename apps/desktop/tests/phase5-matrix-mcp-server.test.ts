/**
 * @fileoverview Tests for Phase 5 Task 4: Matrix-as-an-MCP-Server (`POST /api/v1/mcp`).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ControlPlaneServer } from '../src/server/http/control-plane-server.ts';

async function rpc(url: string, token: string, id: number, method: string, params?: unknown) {
  const res = await fetch(`${url}/api/v1/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  assert.equal(res.status, 200);
  return (await res.json()) as { id: number; result?: Record<string, unknown>; error?: { code: number; message: string } };
}

test('Matrix-as-MCP-Server filters tools/list by scope and executes authorized tools', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-p5-mcp-'));
  const wsDir = join(dir, 'ws-mcp');
  const srv = new ControlPlaneServer({ workspaceDir: wsDir, globalDbPath: join(dir, 'global.db'), port: 0, masterPassphrase: 'test-passphrase-123' });

  try {
    const addr = await srv.start();
    const plane = srv.getControlPlane()!;
    const wsId = plane.globalRegistry.resolveWorkspaceId(wsDir)!;
    const tok = plane.globalRegistry.apiTokens.createToken({
      name: 'mcp-agent',
      scopes: ['workspaces:read', 'tasks:read', 'tasks:write', 'finops:read'],
      workspaceIds: [wsId],
    }).plaintextToken;

    const init = await rpc(addr.url, tok, 1, 'initialize', {});
    assert.equal((init.result as { serverInfo: { name: string } }).serverInfo.name, 'matrix-platform-mcp');

    const listed = await rpc(addr.url, tok, 2, 'tools/list');
    const toolNames = ((listed.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
    assert.ok(toolNames.includes('matrix_list_workspaces'));
    assert.ok(toolNames.includes('matrix_manage_tasks'));
    assert.ok(toolNames.includes('matrix_get_finops'));
    assert.ok(!toolNames.includes('matrix_spawn_swarm'));

    const setRes = await rpc(addr.url, tok, 3, 'tools/call', {
      name: 'matrix_manage_tasks',
      arguments: { workspaceId: wsId, action: 'set', tasks: [{ title: 'MCP task', status: 'pending' }] },
    });
    assert.ok(!setRes.error);
    const text = ((setRes.result as { content: Array<{ text: string }> }).content[0].text);
    assert.ok(text.includes('MCP task'));

    const forbidden = await rpc(addr.url, tok, 4, 'tools/call', {
      name: 'matrix_spawn_swarm',
      arguments: { workspaceId: wsId, title: 'Blocked', workers: [] },
    });
    assert.equal(forbidden.error?.code, -32003);
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
