/**
 * @fileoverview Multimodal image inspection tool (`inspect_image`) and MCP image
 * attachment extractor so agents can visually inspect screenshots and local images.
 */
import { readFileSync, statSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { browserPreviewStore } from '../../customizations/browser-preview.helper.ts';
import { resolveScopedReadPath } from '../../workspace/workspace-scope.helper.ts';

export type ToolImageAttachment = {
  kind: 'image';
  name: string;
  mimeType: string;
  contentBase64: string;
};

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_B64_CHARS = Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 128;
const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

/** Normalizes and validates a raw base64 (or base64url / data-URL-prefixed) image payload. */
export function normalizeValidBase64(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const dataPrefix = trimmed.match(/^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/s);
  let body = (dataPrefix ? dataPrefix[1]! : trimmed).replace(/\s+/g, '');
  if (!body) return null;
  body = body.replace(/-/g, '+').replace(/_/g, '/');
  const mod = body.length % 4;
  if (mod === 1) return null;
  if (mod === 2) body += '==';
  else if (mod === 3) body += '=';
  if (body.length > MAX_B64_CHARS || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return null;
  return body;
}

/** Extracts valid base64 image attachments from `imageDataUrl(s)` or MCP `content[]` image blocks. */
export function extractMcpImageAttachments(res: unknown, maxImages = 2): ToolImageAttachment[] {
  if (!res || typeof res !== 'object' || Array.isArray(res)) return [];
  const obj = res as Record<string, unknown>;
  const out: ToolImageAttachment[] = [];
  const seen = new Set<string>();
  const pushValid = (rawData: unknown, rawMime: unknown): void => {
    if (out.length >= maxImages || typeof rawData !== 'string') return;
    const match = rawData.trim().match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s);
    const mimeType = match ? match[1]! : (typeof rawMime === 'string' && rawMime.startsWith('image/') ? rawMime : 'image/png');
    const contentBase64 = normalizeValidBase64(match ? match[2]! : rawData);
    if (!contentBase64 || seen.has(contentBase64)) return;
    seen.add(contentBase64);
    const ext = mimeType.split('/')[1]?.replace('jpeg', 'jpg') || 'png';
    out.push({ kind: 'image', name: `mcp-screenshot-${out.length + 1}.${ext}`, mimeType, contentBase64 });
  };

  if (Array.isArray(obj.imageDataUrls)) for (const u of obj.imageDataUrls) pushValid(u, null);
  if (typeof obj.imageDataUrl === 'string') pushValid(obj.imageDataUrl, null);
  if (out.length < maxImages && Array.isArray(obj.content)) {
    for (const item of obj.content) {
      if (out.length >= maxImages || !item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (rec.type === 'image') pushValid(rec.data, rec.mimeType);
      else if (rec.type === 'resource' && rec.resource && typeof rec.resource === 'object') {
        const resObj = rec.resource as Record<string, unknown>;
        if (typeof resObj.mimeType === 'string' && resObj.mimeType.startsWith('image/')) pushValid(resObj.blob, resObj.mimeType);
      }
    }
  }
  return out;
}

/** Loads a local image file or the latest browser preview frame as a multimodal image attachment. */
export function runInspectImage(opts: {
  args: Record<string, unknown>;
  mode: 'project' | 'quick_chat';
  workspaceDir?: string;
  scratchDir?: string;
}): { output: string; imageAttachments?: ToolImageAttachment[] } {
  const source = String(opts.args.source ?? '').trim().toLowerCase();
  const rawPath = typeof opts.args.filePath === 'string' ? opts.args.filePath.trim() : '';

  if (source === 'browser_preview' || !rawPath) {
    const dataUrl = browserPreviewStore.getState().lastFrameDataUrl;
    const match = typeof dataUrl === 'string' ? dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s) : null;
    if (!match) {
      return { output: JSON.stringify({ ok: false, error: 'No browser preview frame available. Capture a screenshot or pass filePath.' }) };
    }
    const mimeType = match[1]!;
    const contentBase64 = normalizeValidBase64(match[2]!);
    if (!contentBase64) {
      return { output: JSON.stringify({ ok: false, error: 'Browser preview image payload is invalid or exceeds 4 MiB limit.' }) };
    }
    const sizeBytes = Math.floor((contentBase64.length * 3) / 4);
    const ext = mimeType.split('/')[1]?.replace('jpeg', 'jpg') || 'png';
    const name = `browser-preview.${ext}`;
    return {
      output: JSON.stringify({ ok: true, source: 'browser_preview', name, mimeType, sizeBytes }),
      imageAttachments: [{ kind: 'image', name, mimeType, contentBase64 }],
    };
  }

  const wsRoot = opts.workspaceDir?.trim() || '';
  const scRoot = opts.scratchDir?.trim() || '';
  if (!wsRoot && !scRoot) return { output: JSON.stringify({ ok: false, error: 'No workspace directory available to read image file.' }) };
  let resolved: string;
  if (wsRoot) {
    try { resolved = resolveScopedReadPath(wsRoot, rawPath).abs; }
    catch (err) {
      if (!scRoot) throw err;
      resolved = resolveScopedReadPath(scRoot, rawPath).abs;
    }
  } else {
    resolved = resolveScopedReadPath(scRoot, rawPath).abs;
  }
  const ext = extname(resolved).toLowerCase();
  const mimeType = IMAGE_MIME_BY_EXT[ext];
  if (!mimeType) {
    return { output: JSON.stringify({ ok: false, error: `Unsupported image extension "${ext}". Supported: ${Object.keys(IMAGE_MIME_BY_EXT).join(', ')}.` }) };
  }
  const st = statSync(resolved);
  if (!st.isFile() || st.size <= 0) return { output: JSON.stringify({ ok: false, error: `Image file "${rawPath}" is empty or not a regular file.` }) };
  if (st.size > MAX_IMAGE_BYTES) return { output: JSON.stringify({ ok: false, error: `Image file "${rawPath}" exceeds 4 MiB limit (${st.size} bytes).` }) };
  const contentBase64 = readFileSync(resolved).toString('base64');
  const name = basename(resolved);
  return {
    output: JSON.stringify({ ok: true, source: 'file', filePath: rawPath, name, mimeType, sizeBytes: st.size }),
    imageAttachments: [{ kind: 'image', name, mimeType, contentBase64 }],
  };
}
