/**
 * @fileoverview Scope-filtered `/api/v1/events` SSE and RFC 6455 WebSocket event stream handlers.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { AuthPrincipal } from '../../../../../packages/shared-types/src/index.ts';
import type { DaemonEventBus, MatrixEvent } from '../daemon/daemon-event-bus.ts';
import { isAllowedOrigin } from '../http/http-utils.helper.ts';
import { parseSseTopics } from '../http/sse-events-route.ts';
import type { ApiTokensStore } from '../registry/api-tokens-store.ts';
import { resolveRequestPrincipal } from './api-auth.helper.ts';
import { canReceiveEvent, matchesEventTopics } from './event-scope-filter.helper.ts';
import {
  computeWsAcceptKey, decodeWsFrames, encodeWsFrame, encodeWsText,
  WS_OP_CLOSE, WS_OP_PING, WS_OP_PONG, WS_OP_TEXT,
} from './ws-frame.helper.ts';

/** Streams scope-filtered `DaemonEventBus` events over SSE (`GET /api/v1/events`). */
export function handleV1EventsSse(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  eventBus: DaemonEventBus,
  principal: AuthPrincipal,
  heartbeatMs = 15_000,
): void {
  const topics = parseSseTopics(url.searchParams.get('topics'));
  const filterWs = url.searchParams.get('workspaceId')?.trim() || undefined;
  let closed = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let unsub: (() => void) | undefined;

  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    if (timer) { clearInterval(timer); timer = undefined; }
    unsub?.();
  };

  const writeEvent = (evt: MatrixEvent): void => {
    if (closed || res.writableEnded || res.destroyed) return;
    if (!canReceiveEvent(principal, evt, filterWs)) return;
    try { res.write(`event: ${evt.topic}\nid: ${evt.id}\ndata: ${JSON.stringify(evt)}\n\n`); } catch { cleanup(); }
  };

  req.socket?.setTimeout?.(0);
  req.socket?.setNoDelay?.(true);
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  (res as ServerResponse & { flushHeaders?: () => void }).flushHeaders?.();
  try { res.write(': connected\n\n'); } catch { cleanup(); return; }

  const lastId = typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'].trim() : '';
  if (lastId) {
    const recent = eventBus.recent(undefined, topics === '*' ? undefined : topics);
    const idx = recent.findIndex((e) => e.id === lastId);
    if (idx >= 0) for (const evt of recent.slice(idx + 1)) writeEvent(evt);
  }

  unsub = eventBus.subscribe(topics, writeEvent);
  req.once('close', cleanup);
  req.once('error', cleanup);
  res.once('close', cleanup);
  res.once('error', cleanup);
  timer = setInterval(() => {
    if (closed || res.writableEnded || res.destroyed) return;
    try { res.write(': heartbeat\n\n'); } catch { cleanup(); }
  }, heartbeatMs);
  timer.unref?.();
}

/** Upgrades `GET /api/v1/events` to an authenticated, scope-filtered RFC 6455 WebSocket. */
export function handleV1EventsUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  ctx: {
    port: number; baseUrl: string; authToken: string;
    apiTokens: ApiTokensStore; eventBus: DaemonEventBus; activeSockets: Set<Duplex>;
  },
): void {
  let url: URL;
  try { url = new URL(req.url ?? '/', ctx.baseUrl); } catch {
    try { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch { socket.destroy(); }
    return;
  }
  if (url.pathname !== '/api/v1/events') {
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    return;
  }
  if (!isAllowedOrigin(req, ctx.port)) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  const principal = resolveRequestPrincipal(req, ctx.authToken, ctx.apiTokens);
  if (!principal) {
    socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    return;
  }
  const wsKey = typeof req.headers['sec-websocket-key'] === 'string' ? req.headers['sec-websocket-key'] : '';
  if (!wsKey) {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return;
  }

  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${computeWsAcceptKey(wsKey)}\r\n\r\n`,
  );

  let topics: string[] | '*' = parseSseTopics(url.searchParams.get('topics'));
  let filterWs = url.searchParams.get('workspaceId')?.trim() || undefined;
  let buffer = head.byteLength > 0 ? Buffer.from(head) : Buffer.alloc(0);
  let closed = false;
  ctx.activeSockets.add(socket);

  const unsub = ctx.eventBus.subscribe('*', (evt) => {
    if (closed || socket.destroyed || socket.writableEnded) return;
    if (!matchesEventTopics(evt.topic, topics)) return;
    if (!canReceiveEvent(principal, evt, filterWs)) return;
    try { socket.write(encodeWsText(JSON.stringify(evt))); } catch { cleanup(); socket.destroy(); }
  });

  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    unsub();
    ctx.activeSockets.delete(socket);
  };

  const safeWrite = (data: Buffer | string): boolean => {
    if (closed || socket.destroyed || socket.writableEnded) return false;
    try { socket.write(data); return true; } catch { cleanup(); socket.destroy(); return false; }
  };

  socket.on('data', (chunk: Buffer) => {
    try {
      buffer = buffer.byteLength > 0 ? Buffer.concat([buffer, chunk]) : chunk;
      const { frames, remaining } = decodeWsFrames(buffer);
      buffer = remaining;
      for (const frame of frames) {
        if (frame.opcode === WS_OP_CLOSE) {
          try { socket.end(encodeWsFrame(WS_OP_CLOSE)); } catch { socket.destroy(); }
          cleanup();
          return;
        }
        if (frame.opcode === WS_OP_PING) {
          safeWrite(encodeWsFrame(WS_OP_PONG, frame.payload));
          continue;
        }
        if (frame.opcode === WS_OP_TEXT) {
          try {
            const msg = JSON.parse(frame.payload.toString('utf8')) as { type?: string; topics?: string[] | '*'; workspaceId?: string };
            if (msg.type === 'ping') safeWrite(encodeWsText(JSON.stringify({ type: 'pong' })));
            else if (msg.type === 'subscribe') {
              if (msg.topics === '*' || Array.isArray(msg.topics)) topics = msg.topics;
              if (msg.workspaceId !== undefined) filterWs = msg.workspaceId?.trim() || undefined;
            }
          } catch { /* ignore malformed client JSON */ }
        }
      }
    } catch {
      cleanup();
      socket.destroy();
    }
  });

  socket.once('close', cleanup);
  socket.once('error', cleanup);
}
