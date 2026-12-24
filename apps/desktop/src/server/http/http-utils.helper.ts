/**
 * @fileoverview Shared HTTP response, origin validation, JSON body parsing,
 * and protected-route matching helpers for `ControlPlaneServer`.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { buildContentSecurityPolicy } from '../../main/security-options.ts';
import { buildSessionCookieHeader } from './daemon-auth.helper.ts';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8', '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
};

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
export function isProtectedApiPath(pathname: string, method = 'GET'): boolean {
  if (method.toUpperCase() === 'POST' && /^\/api\/v1\/webhooks\/[^/]+$/.test(pathname)) {
    return false;
  }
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
    || pathname === '/api/v1'
    || pathname.startsWith('/api/v1/')
    || pathname === '/proxy'
    || pathname.startsWith('/proxy/')
  );
}

/** Serves a static UI asset under `uiDir` with strict path containment and CSP. */
export function serveStaticUiAsset(
  uiDir: string, pathname: string, headOnly: boolean, res: ServerResponse,
  opts: { devCookieOnRoot?: boolean; authToken: string },
): void {
  let decoded: string;
  try { decoded = decodeURIComponent(pathname); } catch { sendJson(res, 400, { ok: false, error: 'Malformed path' }); return; }
  if (decoded.includes('\0')) { sendJson(res, 400, { ok: false, error: 'Invalid path' }); return; }
  const rel = decoded === '/' ? 'index.html' : decoded === '/styleguide' ? 'styleguide.html' : decoded.replace(/^\/+/, '');
  const target = resolve(uiDir, rel);
  if (target !== uiDir && !target.startsWith(`${uiDir}${sep}`)) { sendJson(res, 403, { ok: false, error: 'Forbidden path traversal' }); return; }
  let body: Buffer | undefined;
  try {
    if (!existsSync(target) || !statSync(target).isFile()) { sendJson(res, 404, { ok: false, error: 'Asset not found' }); return; }
    if (!headOnly) body = readFileSync(target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') { sendJson(res, 404, { ok: false, error: 'Asset not found' }); return; }
    sendJson(res, 500, { ok: false, error: 'Failed to read static asset' }); return;
  }
  const ext = extname(target).toLowerCase();
  const headers: Record<string, string> = { 'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream', 'Cache-Control': 'no-store' };
  if (ext === '.html') {
    headers['Content-Security-Policy'] = buildContentSecurityPolicy();
    if (opts.devCookieOnRoot === true) headers['Set-Cookie'] = buildSessionCookieHeader(opts.authToken);
  }
  res.writeHead(200, headers);
  res.end(headOnly ? undefined : body);
}
