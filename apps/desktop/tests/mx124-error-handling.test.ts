/**
 * @fileoverview Regression tests for MX-124 backend error handling and SSE/WS resilience.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { DaemonEventBus } from '../src/server/daemon/daemon-event-bus.ts';
import { handleDaemonEventsSse } from '../src/server/http/sse-events-route.ts';
import { handleTurnSseStream } from '../src/server/http/sse-turn-route.ts';
import { serveStaticUiAsset } from '../src/server/http/http-utils.helper.ts';
import { handleV1EventsUpgrade } from '../src/server/api/ws-events-server.ts';
import { handleV1ApiRequest } from '../src/server/api/v1-router.ts';
import { handleDaemonProxyRoute } from '../src/server/api/daemon-proxy-route.ts';
import type { BootstrappedControlPlane } from '../src/server/workspace/workspace-bootstrap.ts';

function makeMockReq(url = '/', headers: Record<string, string> = {}, method = 'GET'): IncomingMessage {
  const req = new EventEmitter() as IncomingMessage & { socket: { setTimeout: () => void; setNoDelay: () => void } };
  req.url = url;
  req.method = method;
  req.headers = headers;
  req.socket = { setTimeout: () => {}, setNoDelay: () => {} };
  return req;
}

function makeMockRes(opts: { throwOnWrite?: boolean } = {}) {
  const chunks: string[] = [];
  let statusCode = 0;
  let headers: Record<string, unknown> = {};
  let ended = false;
  const res = new EventEmitter() as ServerResponse & { writableEnded: boolean; destroyed: boolean };
  Object.defineProperty(res, 'writableEnded', { get: () => ended });
  res.destroyed = false;
  res.writeHead = ((code: number, hdrs?: Record<string, unknown>) => {
    statusCode = code;
    if (hdrs) headers = hdrs;
    return res;
  }) as ServerResponse['writeHead'];
  res.setHeader = ((k: string, v: unknown) => { headers[k] = v; return res; }) as ServerResponse['setHeader'];
  res.write = ((chunk: unknown) => {
    if (opts.throwOnWrite) throw new Error('EPIPE');
    chunks.push(String(chunk));
    return true;
  }) as ServerResponse['write'];
  res.end = ((chunk?: unknown) => {
    if (chunk !== undefined) chunks.push(String(chunk));
    ended = true;
    return res;
  }) as ServerResponse['end'];
  res.destroy = (() => { res.destroyed = true; return res; }) as ServerResponse['destroy'];
  return { res, getStatus: () => statusCode, getBody: () => chunks.join(''), isEnded: () => ended, getHeaders: () => headers };
}

describe('MX-124 backend error handling', () => {
  it('handleDaemonEventsSse cleans up on write throw without uncaught exception', () => {
    const bus = new DaemonEventBus();
    const req = makeMockReq('/api/events');
    const mock = makeMockRes({ throwOnWrite: true });
    assert.doesNotThrow(() => {
      handleDaemonEventsSse(req, mock.res, bus, '*', 60_000);
    });
    // Subsequent publish must not throw either.
    assert.doesNotThrow(() => {
      bus.publish({ topic: 'turn.completed', source: 'test', payload: {} });
    });
  });

  it('handleTurnSseStream cleans up on error event and write failure', () => {
    let unsubbed = false;
    const req = makeMockReq('/api/turns/r1/stream');
    const mock = makeMockRes({ throwOnWrite: true });
    const ok = handleTurnSseStream(req, mock.res, 'r1', {
      subscribe: () => ({ replay: [], done: false, unsubscribe: () => { unsubbed = true; } }),
    }, 60_000);
    assert.equal(ok, true);
    assert.equal(unsubbed, true);
  });

  it('handleV1EventsUpgrade handles malformed URL gracefully', () => {
    let endedMsg = '';
    let destroyed = false;
    const socket = new EventEmitter() as Duplex;
    socket.end = ((msg?: unknown) => { endedMsg = String(msg ?? ''); return socket; }) as Duplex['end'];
    socket.destroy = (() => { destroyed = true; return socket; }) as Duplex['destroy'];
    const req = makeMockReq('http://[bad-url');
    assert.doesNotThrow(() => {
      handleV1EventsUpgrade(req, socket, Buffer.alloc(0), {
        port: 4173,
        baseUrl: 'http://127.0.0.1:4173',
        authToken: 'tok',
        apiTokens: {} as never,
        eventBus: new DaemonEventBus(),
        activeSockets: new Set(),
      });
    });
    assert.ok(endedMsg.includes('400 Bad Request') || destroyed);
  });

  it('serveStaticUiAsset returns 404 for missing file and 400 for malformed path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mx124-static-'));
    try {
      const m1 = makeMockRes();
      serveStaticUiAsset(dir, '/missing.js', false, m1.res, { authToken: 't' });
      assert.equal(m1.getStatus(), 404);

      const m2 = makeMockRes();
      serveStaticUiAsset(dir, '/%E0%A4%A', false, m2.res, { authToken: 't' });
      assert.equal(m2.getStatus(), 400);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handleV1ApiRequest catches errors thrown inside inbound webhook handler', async () => {
    const req = makeMockReq('/api/v1/webhooks/hook-1', {}, 'POST');
    const mock = makeMockRes();
    const plane = {
      globalRegistry: {
        webhooks: {
          getWebhook: () => { throw new Error('boom'); },
        },
      },
      eventBus: new DaemonEventBus(),
    } as unknown as BootstrappedControlPlane;
    const matched = await handleV1ApiRequest(
      req,
      mock.res,
      new URL('http://127.0.0.1:4173/api/v1/webhooks/hook-1'),
      { plane, principal: null, port: 4173, baseUrl: 'http://127.0.0.1:4173' },
    );
    assert.equal(matched, true);
    assert.equal(mock.getStatus(), 400);
    assert.ok(mock.getBody().includes('boom'));
  });

  it('handleDaemonProxyRoute returns 400 on malformed workspaceId encoding', async () => {
    const req = makeMockReq('/proxy/%E0%A4%A/v1/chat/completions', {}, 'POST');
    const mock = makeMockRes();
    const plane = {
      globalRegistry: { settings: { getGlobalSettings: () => ({ daemonProxyEnabled: true }) } },
      eventBus: new DaemonEventBus(),
    } as unknown as BootstrappedControlPlane;
    const matched = await handleDaemonProxyRoute(
      req,
      mock.res,
      new URL('http://127.0.0.1:4173/proxy/%E0%A4%A/v1/chat/completions'),
      plane,
      { kind: 'session', tokenId: 's', scopes: ['*'], workspaceIds: ['*'] } as never,
      { enableDaemonProxy: true },
    );
    assert.equal(matched, true);
    assert.equal(mock.getStatus(), 400);
    assert.ok(mock.getBody().includes('Malformed workspaceId'));
  });
});
