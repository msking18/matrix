/**
 * @fileoverview Integration tests for Phase 5 Task 3: scope-filtered `/api/v1/events` SSE & WebSocket.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ControlPlaneServer } from '../src/server/http/control-plane-server.ts';

test('v1/events SSE enforces scope, workspace filtering, and Last-Event-ID replay', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-p5-sse-'));
  const wsDir = join(dir, 'ws-1');
  const srv = new ControlPlaneServer({ workspaceDir: wsDir, globalDbPath: join(dir, 'global.db'), port: 0, masterPassphrase: 'test-passphrase-123' });

  try {
    const addr = await srv.start();
    const plane = srv.getControlPlane()!;
    const wsId = plane.globalRegistry.resolveWorkspaceId(wsDir)!;
    const tok = plane.globalRegistry.apiTokens.createToken({ name: 'task-watcher', scopes: ['tasks:read'], workspaceIds: [wsId] }).plaintextToken;

    const e1 = plane.eventBus.publish({ topic: 'task.updated', source: 'test', workspaceId: wsId, payload: { id: 't1' } });
    plane.eventBus.publish({ topic: 'turn.started', source: 'test', workspaceId: wsId, payload: { id: 'r1' } });
    plane.eventBus.publish({ topic: 'task.updated', source: 'test', workspaceId: 'other-ws', payload: { id: 't2' } });
    const e4 = plane.eventBus.publish({ topic: 'task.updated', source: 'test', workspaceId: wsId, payload: { id: 't3' } });

    const ac = new AbortController();
    const res = await fetch(`${addr.url}/api/v1/events?topics=task.*`, {
      headers: { authorization: `Bearer ${tok}`, 'last-event-id': e1.id },
      signal: ac.signal,
    });
    assert.equal(res.status, 200);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = '';
    while (!buf.includes(e4.id)) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
    }
    ac.abort();

    assert.ok(buf.includes(e4.id));
    assert.ok(!buf.includes('r1'));
    assert.ok(!buf.includes('other-ws'));
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v1/events WebSocket streams scope-filtered events and supports ping/subscribe', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-p5-ws-'));
  const wsDir = join(dir, 'ws-1');
  const srv = new ControlPlaneServer({ workspaceDir: wsDir, globalDbPath: join(dir, 'global.db'), port: 0, masterPassphrase: 'test-passphrase-123' });

  try {
    const addr = await srv.start();
    const plane = srv.getControlPlane()!;
    const wsId = plane.globalRegistry.resolveWorkspaceId(wsDir)!;
    const tok = plane.globalRegistry.apiTokens.createToken({ name: 'ws-client', scopes: ['tasks:read'], workspaceIds: [wsId] }).plaintextToken;

    const wsUrl = addr.url.replace(/^http/, 'ws') + '/api/v1/events';
    const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${tok}` } } as never);

    const received: Array<Record<string, unknown>> = [];
    await new Promise<void>((resolveOpen, rejectOpen) => {
      ws.addEventListener('open', () => resolveOpen());
      ws.addEventListener('error', (err) => rejectOpen(err));
    });
    ws.addEventListener('message', (ev) => {
      received.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    });

    ws.send(JSON.stringify({ type: 'ping' }));
    plane.eventBus.publish({ topic: 'turn.started', source: 'test', workspaceId: wsId, payload: { secret: 'no' } });
    plane.eventBus.publish({ topic: 'task.updated', source: 'test', workspaceId: wsId, payload: { taskId: 't-ws-1' } });

    await new Promise<void>((resolveWait) => {
      const check = () => (received.some((m) => m.topic === 'task.updated') && received.some((m) => m.type === 'pong')) ? resolveWait() : setTimeout(check, 20);
      check();
    });

    assert.ok(received.some((m) => m.type === 'pong'));
    assert.ok(received.some((m) => m.topic === 'task.updated'));
    assert.ok(!received.some((m) => m.topic === 'turn.started'));
    ws.close();
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
