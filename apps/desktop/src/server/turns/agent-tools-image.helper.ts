/**
 * @fileoverview Multimodal image inspection tool (`inspect_image`) and MCP image
 * attachment extractor so agents can visually inspect screenshots and local images.
 */
import { readFileSync, statSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { browserPreviewStore } from '../customizations/browser-preview.helper.ts';
import { resolveScopedReadPath } from '../workspace/workspace-scope.helper.ts';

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

/** Extracts valid base64 `type: "image"` blocks from an MCP tool result for multimodal delivery. */
export function extractMcpImageAttachments(res: unknown, maxImages = 2): ToolImageAttachment[] {
  if (!res || typeof res !== 'object' || Array.isArray(res)) return [];
  const content = (res as { content?: unknown }).content;
  if (!Array.isArray(content)) return [];
  const out: ToolImageAttachment[] = [];
  for (let i = 0; i < content.length && out.length < maxImages; i++) {
    const item = content[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (rec.type !== 'image' || typeof rec.data !== 'string' || rec.data.length === 0) continue;
    if (rec.data.length > MAX_B64_CHARS) continue;
    const mimeType = typeof rec.mimeType === 'string' && rec.mimeType.startsWith('image/') ? rec.mimeType : 'image/png';
    const ext = mimeType.split('/')[1]?.replace('jpeg', 'jpg') || 'png';
    out.push({ kind: 'image', name: `mcp-screenshot-${out.length + 1}.${ext}`, mimeType, contentBase64: rec.data });
  }
  return out;
}

/** Loads a local image file or the latest browser preview frame as a multimodal image attachment. */
export function runInspectImage(opts: {
  args: Record<string, unknown>;
  mode: 'project' | 'impromptu';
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
    const contentBase64 = match[2]!.trim();
    if (contentBase64.length > MAX_B64_CHARS) {
      return { output: JSON.stringify({ ok: false, error: 'Browser preview image exceeds 4 MiB limit.' }) };
    }
    const sizeBytes = Math.floor((contentBase64.length * 3) / 4);
    const ext = mimeType.split('/')[1]?.replace('jpeg', 'jpg') || 'png';
    const name = `browser-preview.${ext}`;
    return {
      output: JSON.stringify({ ok: true, source: 'browser_preview', name, mimeType, sizeBytes }),
      imageAttachments: [{ kind: 'image', name, mimeType, contentBase64 }],
    };
  }

  const root = opts.workspaceDir?.trim() || opts.scratchDir?.trim() || '';
  if (!root) return { output: JSON.stringify({ ok: false, error: 'No workspace directory available to read image file.' }) };
  const resolved = resolveScopedReadPath(root, rawPath).abs;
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
