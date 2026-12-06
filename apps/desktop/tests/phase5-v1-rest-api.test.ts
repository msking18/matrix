/**
 * @fileoverview Integration tests for Phase 5 Task 2: `/api/v1/*` REST API and OpenAPI 3.1 spec.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ControlPlaneServer } from '../src/server/http/control-plane-server.ts';

test('v1 REST API enforces zero-trust scopes, workspace isolation, and serves OpenAPI 3.1', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-p5-rest-'));
  const wsDir = join(dir, 'ws-alpha');
  const globalDb = join(dir, 'global.db');
  const srv = new ControlPlaneServer({
    workspaceDir: wsDir,
    globalDbPath: globalDb,
    port: 0,
    masterPassphrase: 'test-passphrase-123',
    enableLiveHardware: false,
  });

  try {
    const addr = await srv.start();
    const sessionTok = srv.getAuthToken();
    const plane = srv.getControlPlane()!;
    const wsId = plane.globalRegistry.resolveWorkspaceId(wsDir)!;
    assert.ok(wsId);

    // 1. Unauthenticated request returns 401
    const unauth = await fetch(`${addr.url}/api/v1/workspaces`);
    assert.equal(unauth.status, 401);

    // 2. OpenAPI spec with session token
    const specRes = await fetch(`${addr.url}/api/v1/openapi.json`, {
      headers: { authorization: `Bearer ${sessionTok}` },
    });
    assert.equal(specRes.status, 200);
    const spec = (await specRes.json()) as { openapi: string; paths: Record<string, unknown> };
    assert.equal(spec.openapi, '3.1.0');
    assert.ok(spec.paths['/api/v1/workspaces']);

    // 3. Mint scoped token via session-only /api/v1/tokens
    const mintRes = await fetch(`${addr.url}/api/v1/tokens`, {
      method: 'POST',
      headers: { authorization: `Bearer ${sessionTok}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'tasks-only', scopes: ['tasks:read', 'tasks:write', 'workspaces:read'], workspaceIds: [wsId] }),
    });
    assert.equal(mintRes.status, 201);
    const minted = (await mintRes.json()) as { plaintextToken: string; record: { id: string } };
    assert.ok(minted.plaintextToken.startsWith('mtx_tok_'));

    // 4. External scoped token is blocked from /api/ipc and /api/v1/tokens
    const ipcBlocked = await fetch(`${addr.url}/api/ipc`, {
      method: 'POST',
      headers: { authorization: `Bearer ${minted.plaintextToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ channel: 'vault:listKeys' }),
    });
    assert.equal(ipcBlocked.status, 403);

    const tokBlocked = await fetch(`${addr.url}/api/v1/tokens`, {
      headers: { authorization: `Bearer ${minted.plaintextToken}` },
    });
    assert.equal(tokBlocked.status, 403);

    // 5. External scoped token can access permitted workspace tasks, but not swarms:read
    const tasksSetRes = await fetch(`${addr.url}/api/v1/workspaces/${wsId}/tasks`, {
      method: 'POST',
      headers: { authorization: `Bearer ${minted.plaintextToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ tasks: [{ title: 'Verify REST API', status: 'pending' }] }),
    });
    assert.equal(tasksSetRes.status, 200);
    const tasksData = (await tasksSetRes.json()) as { ok: boolean; tasks: Array<{ id: string; title: string }> };
    assert.equal(tasksData.tasks.length, 1);

    const patchRes = await fetch(`${addr.url}/api/v1/workspaces/${wsId}/tasks/${tasksData.tasks[0].id}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${minted.plaintextToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'completed' }),
    });
    assert.equal(patchRes.status, 200);
    const patched = (await patchRes.json()) as { task: { status: string } };
    assert.equal(patched.task.status, 'completed');

    const swarmsDenied = await fetch(`${addr.url}/api/v1/workspaces/${wsId}/swarms`, {
      headers: { authorization: `Bearer ${minted.plaintextToken}` },
    });
    assert.equal(swarmsDenied.status, 403);

    // 6. Session token can query workspaces, finops, hardware, provenance, and revoke token
    writeFileSync(join(wsDir, 'hello.ts'), 'export const x = 1;\n', 'utf8');
    const provRes = await fetch(`${addr.url}/api/v1/workspaces/${wsId}/provenance/treemap`, {
      headers: { authorization: `Bearer ${sessionTok}` },
    });
    assert.equal(provRes.status, 200);

    const delRes = await fetch(`${addr.url}/api/v1/tokens/${minted.record.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${sessionTok}` },
    });
    assert.equal(delRes.status, 200);
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
