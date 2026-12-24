/**
 * @fileoverview Server-Sent Events (SSE) stream route handler for live and replayed
 * turn execution telemetry (`GET /api/turns/:runId/stream`, ADR D14).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { TurnStreamEvent, TurnStreamEventType } from '../../ipc/ipc-contracts.ts';

/** Subscription handle returned by `AgentTurnRunner.subscribe`. */
export type TurnStreamSubscription =
  | (() => void)
  | { replay: TurnStreamEvent[]; done: boolean; unsubscribe: () => void };

/** Minimal turn runner contract required by {@link handleTurnSseStream}. */
export interface TurnStreamRunnerPort {
  subscribe(runId: string, onEvent: (evt: TurnStreamEvent) => void): TurnStreamSubscription | null;
  subscribeNodeEvents?(nodeId: string, onEvent: (evt: Record<string, unknown>) => void): () => void;
}

const TERMINAL_EVENTS = new Set<TurnStreamEventType>(['turn_completed', 'turn_error', 'turn_aborted']);
const HEARTBEAT_MS = 15_000;

/**
 * Streams buffered and live SSE events for `runId` over `res`.
 * Returns `false` if `runId` is unknown so the caller can return HTTP 404.
 */
export function handleTurnSseStream(
  req: IncomingMessage, res: ServerResponse, runId: string, turnRunner: TurnStreamRunnerPort, heartbeatMs = HEARTBEAT_MS,
): boolean {
  const queued: TurnStreamEvent[] = [];
  let ready = false, closed = false, lastSeq = -Infinity;
  let timer: ReturnType<typeof setInterval> | undefined;
  let unsubscribeFn: (() => void) | undefined;

  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    if (timer) { clearInterval(timer); timer = undefined; }
    unsubscribeFn?.();
  };
  const emit = (evt: TurnStreamEvent): void => {
    if (closed || evt.seq <= lastSeq || res.writableEnded || res.destroyed) return;
    lastSeq = evt.seq;
    try {
      res.write(`event: ${evt.eventType}\nid: ${evt.seq}\ndata: ${JSON.stringify(evt)}\n\n`);
    } catch { cleanup(); return; }
    if (TERMINAL_EVENTS.has(evt.eventType)) { cleanup(); if (!res.writableEnded) res.end(); }
  };

  const sub = turnRunner.subscribe(runId, (evt) => { if (ready) emit(evt); else queued.push(evt); });
  if (!sub) return false;
  unsubscribeFn = typeof sub === 'function' ? sub : sub.unsubscribe;

  req.socket?.setTimeout?.(0);
  req.socket?.setNoDelay?.(true);
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  (res as ServerResponse & { flushHeaders?: () => void }).flushHeaders?.();
  try { res.write(': connected\n\n'); } catch { cleanup(); return true; }
  req.once('close', cleanup);
  req.once('error', cleanup);
  res.once('close', cleanup);
  res.once('error', cleanup);

  for (const evt of (typeof sub === 'function' ? [] : sub.replay)) emit(evt);
  ready = true;
  for (const evt of queued) emit(evt);
  queued.length = 0;

  if (closed || (typeof sub !== 'function' && sub.done)) {
    cleanup();
    if (!res.writableEnded) res.end();
    return true;
  }
  timer = setInterval(() => {
    if (closed || res.writableEnded || res.destroyed) return;
    try { res.write(': heartbeat\n\n'); } catch { cleanup(); }
  }, heartbeatMs);
  timer.unref?.();
  return true;
}

/** Streams live node-level events (e.g. background sub-agent parent continuations) over SSE. */
export function handleNodeEventsSse(
  req: IncomingMessage, res: ServerResponse, nodeId: string, turnRunner: TurnStreamRunnerPort,
): boolean {
  if (!turnRunner.subscribeNodeEvents) return false;
  let closed = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let unsubscribeFn: (() => void) | undefined;
  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    if (timer) { clearInterval(timer); timer = undefined; }
    unsubscribeFn?.();
  };
  req.socket?.setTimeout?.(0);
  req.socket?.setNoDelay?.(true);
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  (res as ServerResponse & { flushHeaders?: () => void }).flushHeaders?.();
  unsubscribeFn = turnRunner.subscribeNodeEvents(nodeId, (evt) => {
    if (closed || res.writableEnded || res.destroyed) return;
    const type = typeof evt.type === 'string' ? evt.type : 'node_event';
    try { res.write(`event: ${type}\ndata: ${JSON.stringify(evt)}\n\n`); } catch { cleanup(); }
  });
  req.once('close', cleanup);
  req.once('error', cleanup);
  res.once('close', cleanup);
  res.once('error', cleanup);
  timer = setInterval(() => {
    if (closed || res.writableEnded || res.destroyed) return;
    try { res.write(': heartbeat\n\n'); } catch { cleanup(); }
  }, HEARTBEAT_MS);
  timer.unref?.();
  return true;
}
