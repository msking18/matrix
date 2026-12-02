/**
 * @fileoverview Shared HTTP response, origin validation, JSON body parsing,
 * and protected-route matching helpers for `ControlPlaneServer`.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

const MAX_BODY_BYTES = 8 * 1024 * 1024;

/** Writes a JSON HTTP response with `no-store` caching. */
export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

/** Validates that browser `Origin` headers match loopback on the active port. */
export function isAllowedOrigin(req: IncomingMessage, port: number): boolean {
  const origin = req.headers.origin;
  return origin === undefined || origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
}

/** Validates HTTP method, loopback origin, and non-empty decoded route parameter. */
export function guardTurnRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: 'GET' | 'POST',
  rawRunId: string,
  port: number,
): string | null {
  if (req.method !== method) {
    res.setHeader('Allow', method);
    sendJson(res, 405, { ok: false, error: `Method not allowed; use ${method}` });
    return null;
  }
  if (!isAllowedOrigin(req, port)) {
    sendJson(res, 403, { ok: false, error: 'Forbidden cross-origin turn request' });
    return null;
  }
  try {
    const runId = decodeURIComponent(rawRunId).trim();
    if (runId.length > 0) return runId;
  } catch { /* fall through */ }
  sendJson(res, 400, { ok: false, error: 'Invalid turn runId' });
  return null;
}

/** Reads and parses a bounded JSON request body (<= 8 MiB). */
export async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if ((total += buf.byteLength) > MAX_BODY_BYTES) throw new Error('Request body exceeds 8 MiB limit');
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw.length === 0 ? {} : (JSON.parse(raw) as unknown);
}

/** Returns `true` for daemon API paths requiring Bearer/cookie authentication. */
export function isProtectedApiPath(pathname: string): boolean {
  return (
    pathname === '/api/ipc'
    || pathname === '/api/events'
    || pathname === '/api/attachments'
    || pathname === '/api/daemon'
    || pathname.startsWith('/api/daemon/')
    || pathname.startsWith('/api/turns/')
    || pathname.startsWith('/api/nodes/')
    || pathname === '/api/provenance'
    || pathname.startsWith('/api/provenance/')
  );
}
