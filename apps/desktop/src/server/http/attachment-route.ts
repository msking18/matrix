/**
 * @fileoverview Safe HTTP route (`GET /api/attachments`) serving persisted chat images and files.
 */
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolveStoredAttachmentPath } from '../turns/context/attachment-storage.helper.ts';

/** Serves a persisted chat attachment from `.matrix/attachments` or `~/.matrix/attachments`. */
export function handleAttachmentRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  opts: { workspaceDir?: string; globalDbPath?: string },
): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'Method not allowed' }));
    return;
  }
  const scope = url.searchParams.get('scope') ?? '';
  const scopeId = url.searchParams.get('id') ?? '';
  const fileName = url.searchParams.get('file') ?? '';
  const hit = resolveStoredAttachmentPath({
    scope, scopeId, fileName, workspaceDir: opts.workspaceDir, globalDbPath: opts.globalDbPath,
  });
  if (!hit) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'Attachment not found' }));
    return;
  }
  const buf = readFileSync(hit.absPath);
  res.writeHead(200, {
    'Content-Type': hit.mimeType,
    'Content-Length': String(buf.byteLength),
    'Cache-Control': 'private, max-age=3600',
    'X-Content-Type-Options': 'nosniff',
  });
  if (req.method === 'HEAD') res.end(); else res.end(buf);
}
