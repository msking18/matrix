/**
 * @fileoverview Integration tests for `@matrix/sdk` (`MatrixClient` REST, MCP, SSE, and WebSocket).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ControlPlaneServer } from '../../../apps/desktop/src/server/http/control-plane-server.ts';
import { MatrixApiError, MatrixClient } from '../src/index.ts';

test('@matrix/sdk MatrixClient performs REST, token, MCP, and SSE round-trips', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-p5-sdk-'));
  const wsDir = join(dir, 'ws-sdk');
  const srv = new ControlPlaneServer({ workspaceDir: wsDir, globalDbPath: join(dir, 'global.db'), port: 0, masterPassphrase: 'test-passphrase-123' });

  try {
    const addr = await srv.start();
    const plane = srv.getControlPlane()!;
    const wsId = plane.globalRegistry.resolveWorkspaceId(wsDir)!;
    const sessionClient = new MatrixClient({ baseUrl: addr.url, token: srv.getAuthToken() });

    const wsList = await sessionClient.listWorkspaces();
    assert.equal(wsList.ok, true);
    assert.ok(wsList.registered.active.length >= 1);

    const createdTok = await sessionClient.createToken({ name: 'sdk-test', scopes: ['tasks:read', 'tasks:write', 'workspaces:read'] });
    const extClient = new MatrixClient({ baseUrl: addr.url, token: createdTok.plaintextToken });

    await extClient.setTasks(wsId, { tasks: [{ title: 'SDK Task', status: 'pending' }] });
    const tasksRes = await extClient.listTasks(wsId);
    assert.equal(tasksRes.tasks.length, 1);

    await assert.rejects(() => extClient.listTokens(), (err: unknown) => err instanceof MatrixApiError && err.status === 403);

    const mcpRes = await extClient.callMatrixMcp('tools/list');
    assert.ok(Array.isArray((mcpRes.result as { tools: unknown[] }).tools));

    const ac = new AbortController();
    const eventsPromise = (async () => {
      for await (const evt of extClient.subscribeEventsSse({ topics: ['task.*'], signal: ac.signal })) {
        ac.abort();
        return evt;
      }
      return null;
    })();
    await new Promise((r) => setTimeout(r, 40));
    plane.eventBus.publish({ topic: 'task.updated', source: 'sdk-test', workspaceId: wsId, payload: { ok: true } });
    const received = await eventsPromise.catch(() => null);
    assert.equal(received?.topic, 'task.updated');
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
