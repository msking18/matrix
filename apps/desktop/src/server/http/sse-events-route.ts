/**
 * @fileoverview Server-Sent Events (SSE) route handler for daemon-wide `DaemonEventBus`
 * topic streaming (`GET /api/events`).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DaemonEventBus, MatrixEvent } from '../daemon/daemon-event-bus.ts';

const HEARTBEAT_MS = 15_000;

/** Parses an optional `?topics=a,b` query parameter into a topic filter list or `'*'`. */
export function parseSseTopics(rawTopics: string | null): string[] | '*' {
  const trimmed = rawTopics?.trim();
  if (!trimmed || trimmed === '*') return '*';
  const list = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? list : '*';
}

/**
 * Streams live `DaemonEventBus` events matching `topics` over SSE with keepalive
 * heartbeats and clean disconnect teardown.
 */
export function handleDaemonEventsSse(
  req: IncomingMessage,
  res: ServerResponse,
  eventBus: DaemonEventBus,
  topics: string[] | '*',
  heartbeatMs = HEARTBEAT_MS,
): void {
  let closed = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let unsubscribeFn: (() => void) | undefined;

  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    if (timer) { clearInterval(timer); timer = undefined; }
    unsubscribeFn?.();
  };

  const writeEvent = (evt: MatrixEvent): void => {
    if (closed || res.writableEnded || res.destroyed) return;
    try { res.write(`event: ${evt.topic}\nid: ${evt.id}\ndata: ${JSON.stringify(evt)}\n\n`); } catch { cleanup(); }
  };

  req.socket?.setTimeout?.(0);
  req.socket?.setNoDelay?.(true);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  (res as ServerResponse & { flushHeaders?: () => void }).flushHeaders?.();
  try { res.write(': connected\n\n'); } catch { cleanup(); return; }

  const lastEventId = typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'].trim() : '';
  if (lastEventId) {
    const recent = eventBus.recent(undefined, topics === '*' ? undefined : topics);
    const idx = recent.findIndex((e) => e.id === lastEventId);
    if (idx >= 0) {
      for (const evt of recent.slice(idx + 1)) writeEvent(evt);
    }
  }

  unsubscribeFn = eventBus.subscribe(topics, writeEvent);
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
