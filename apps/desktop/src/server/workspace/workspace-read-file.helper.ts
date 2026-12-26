/**
 * @fileoverview Contained workspace file reader for `workspace:readFile` IPC previews (`apps/desktop`).
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { isProtectedPathOrCommand } from '../../../../../packages/security-vault/src/index.ts';
import type { WorkspaceReadFileResult } from '../../ipc/harness-contracts.ts';
import { resolveScopedReadPath } from './workspace-scope.helper.ts';
import type { WorkspaceFolderConfig } from './workspace-settings-store.ts';

const MAX_BYTES = 512 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_LINES = 2500;
const RASTER_IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.avif': 'image/avif',
};
const IGNORED_SEGMENTS = new Set(['.git', 'node_modules']);
const isBlockedMatrixRel = (segments: string[]): boolean => {
  if (segments[0] !== '.matrix') return false;
  const sub = (segments[1] || '').toLowerCase();
  return sub === 'checkpoints' || sub === 'matrix.db' || sub.startsWith('matrix.db-');
};

/**
 * Safely reads a UTF-8 text file contained within `workspaceDir` (or attached `@ext/` external folders),
 * enforcing canonical symlink containment, vault protection checks, binary detection, and size/line caps.
 */
export function readContainedWorkspaceFile(
  workspaceDir: string,
  rawFilePath: string,
  folders?: WorkspaceFolderConfig,
): WorkspaceReadFileResult {
  if (!workspaceDir?.trim()) throw new Error('No active project workspace is open');
  if (!rawFilePath?.trim()) throw new Error('filePath is required');
  if (workspaceDir.includes('\0') || rawFilePath.includes('\0')) {
    throw new Error('Invalid null byte in file path');
  }

  const trimmed = rawFilePath.trim();
  let realTarget: string;
  let resultFilePath: string;

  if ((trimmed.startsWith('@ext/') || isAbsolute(trimmed)) && (folders?.externalFolders?.length ?? 0) > 0) {
    let resolved: ReturnType<typeof resolveScopedReadPath>;
    try {
      resolved = resolveScopedReadPath(workspaceDir, trimmed, folders);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/Path not found:/i.test(msg)) throw new Error(`File not found: ${rawFilePath}`);
      throw err;
    }
    if (!statSync(resolved.abs).isFile()) throw new Error(`Path is not a file: ${rawFilePath}`);
    realTarget = resolved.abs;
    resultFilePath = resolved.rel;
    if (isProtectedPathOrCommand(realTarget).blocked) {
      throw new Error('Access denied for protected path');
    }
  } else {
    const root = resolve(workspaceDir);
    const realRoot = realpathSync(root);
    const abs = resolve(root, trimmed);
    const rel = relative(root, abs);
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error('Access denied: path escapes workspace root');
    }
    if (!existsSync(abs)) throw new Error(`File not found: ${rawFilePath}`);
    if (!statSync(abs).isFile()) throw new Error(`Path is not a file: ${rawFilePath}`);

    realTarget = realpathSync(abs);
    const realRel = relative(realRoot, realTarget);
    if (realRel.startsWith('..') || isAbsolute(realRel)) {
      throw new Error('Access denied: symlink escapes workspace root');
    }
    const segments = realRel.split(sep).filter(Boolean);
    if (segments.some((seg) => IGNORED_SEGMENTS.has(seg)) || isBlockedMatrixRel(segments)) {
      throw new Error('Access denied for ignored directory');
    }
    const isSafeMatrix = segments[0] === '.matrix' && !isBlockedMatrixRel(segments);
    if (!isSafeMatrix && (isProtectedPathOrCommand(abs).blocked || isProtectedPathOrCommand(realTarget).blocked)) {
      throw new Error('Access denied for protected path');
    }
    resultFilePath = realRel.split(sep).join('/');
  }
  const base = basename(realTarget).toLowerCase();
  if (base === '.env' || base.startsWith('.env.') || /\.(pem|key|p12|pfx)$/i.test(base)) {
    throw new Error('Access denied for protected path');
  }

  const buf = readFileSync(realTarget);
  const sizeBytes = buf.byteLength;
  const ext = extname(realTarget).toLowerCase();
  const rasterMime = RASTER_IMAGE_MIME[ext];
  if (rasterMime) {
    if (sizeBytes > MAX_IMAGE_BYTES) throw new Error('Image exceeds 8 MB preview limit');
    return {
      filePath: resultFilePath, content: '', lineCount: 0, sizeBytes, truncated: false,
      isImage: true, mimeType: rasterMime, imageDataUrl: `data:${rasterMime};base64,${buf.toString('base64')}`,
    };
  }
  if (buf.subarray(0, Math.min(8192, buf.length)).includes(0)) {
    throw new Error('Cannot preview binary file');
  }

  let truncated = sizeBytes > MAX_BYTES;
  const bounded = truncated ? buf.subarray(0, MAX_BYTES) : buf;
  let content = bounded.toString('utf8');
  const lines = content.split(/\r?\n/);
  let lineCount = lines.length;
  if (lineCount > MAX_LINES) {
    content = lines.slice(0, MAX_LINES).join('\n');
    lineCount = MAX_LINES;
    truncated = true;
  }

  const isSvg = ext === '.svg' && !truncated;
  return {
    filePath: resultFilePath,
    content,
    lineCount,
    sizeBytes,
    truncated,
    ...(isSvg ? { isImage: true, mimeType: 'image/svg+xml', imageDataUrl: `data:image/svg+xml;base64,${buf.toString('base64')}` } : {}),
  };
}
