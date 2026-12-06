/**
 * @fileoverview SSE AsyncGenerator and WebSocket client helpers for `@matrix/sdk`.
 */
import type { EventSubscribeOptions, MatrixSdkEvent } from './sdk-types.ts';
import { MatrixApiError } from './sdk-types.ts';

function buildEventUrl(baseUrl: string, opts: EventSubscribeOptions, ws = false): string {
  const url = new URL('/api/v1/events', baseUrl);
  if (ws) url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  if (opts.topics && opts.topics !== '*' && opts.topics.length > 0) {
    url.searchParams.set('topics', opts.topics.join(','));
  }
  if (opts.workspaceId) url.searchParams.set('workspaceId', opts.workspaceId);
  return url.toString();
}

/** Streams scope-filtered `MatrixSdkEvent` items over SSE (`/api/v1/events`). */
export async function* subscribeSseStream(
  baseUrl: string,
  token: string,
  opts: EventSubscribeOptions = {},
  fetchFn: typeof fetch = fetch,
): AsyncGenerator<MatrixSdkEvent> {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (opts.lastEventId) headers['last-event-id'] = opts.lastEventId;
  const res = await fetchFn(buildEventUrl(baseUrl, opts, false), { headers, signal: opts.signal });
  if (!res.ok || !res.body) throw new MatrixApiError(res.status, `SSE subscription failed (${res.status})`);

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const dataLines = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
        if (dataLines.length === 0) continue;
        yield JSON.parse(dataLines.join('\n')) as MatrixSdkEvent;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/** Opens an authenticated WebSocket subscription to `/api/v1/events`. */
export function connectEventsWebSocket(
  baseUrl: string,
  token: string,
  opts: EventSubscribeOptions = {},
  onEvent?: (evt: MatrixSdkEvent) => void,
): WebSocket {
  const ws = new WebSocket(buildEventUrl(baseUrl, opts, true), {
    headers: { authorization: `Bearer ${token}` },
  } as never);
  if (onEvent) {
    ws.addEventListener('message', (ev) => {
      try {
        const parsed = JSON.parse(String(ev.data)) as MatrixSdkEvent & { type?: string };
        if (parsed && typeof parsed.topic === 'string') onEvent(parsed);
      } catch { /* ignore non-event control frames */ }
    });
  }
  return ws;
}
