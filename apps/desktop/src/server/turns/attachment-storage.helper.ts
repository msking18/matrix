/**
 * @fileoverview Disk persistence and safe path resolution for pasted/attached chat files & images
 * (`.matrix/attachments/<nodeId>/` for project chats, `~/.matrix/attachments/<convId>/` for impromptu).
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import type { HarnessAttachmentInput } from '../../ipc/harness-contracts.ts';

export interface StoredAttachmentMeta {
  kind: string;
  name: string;
  path?: string;
  mimeType?: string;
  sizeBytes?: number;
  storageScope?: 'project' | 'impromptu';
  storageId?: string;
  storedFile?: string;
}

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.csv': 'text/csv; charset=utf-8',
};

const EXT_BY_MIME: Record<string, string> = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/bmp': '.bmp',
};

const sanitizeSegment = (raw: string, fallback = 'item'): string => {
  const clean = basename(String(raw || '')).replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^\.+/, '');
  return clean.slice(0, 96) || fallback;
};

/** Resolves the base attachments root directory for project or impromptu scope. */
export function resolveAttachmentsBaseDir(opts: {
  scope: 'project' | 'impromptu';
  workspaceDir?: string;
  globalDbPath?: string;
}): string | null {
  if (opts.scope === 'project') {
    return opts.workspaceDir?.trim() ? join(resolve(opts.workspaceDir), '.matrix', 'attachments') : null;
  }
  const gp = opts.globalDbPath?.trim();
  const isRealFile = Boolean(gp && gp !== ':memory:' && !gp.startsWith('file:'));
  return isRealFile ? join(dirname(resolve(gp!)), 'attachments') : join(homedir(), '.matrix', 'attachments');
}

/** Persists incoming turn attachments to disk and returns lightweight metadata (no base64 in SQLite). */
export function persistTurnAttachments(opts: {
  mode: 'project' | 'impromptu';
  workspaceDir?: string;
  globalDbPath?: string;
  scopeId: string;
  attachments?: HarnessAttachmentInput[];
}): { meta: StoredAttachmentMeta[]; hydrated: HarnessAttachmentInput[] } {
  const list = Array.isArray(opts.attachments) ? opts.attachments : [];
  if (!list.length) return { meta: [], hydrated: [] };
  const baseDir = resolveAttachmentsBaseDir({ scope: opts.mode, workspaceDir: opts.workspaceDir, globalDbPath: opts.globalDbPath });
  const safeScope = sanitizeSegment(opts.scopeId, 'chat');
  const scopeDir = baseDir ? join(baseDir, safeScope) : null;
  const meta: StoredAttachmentMeta[] = [];
  const hydrated: HarnessAttachmentInput[] = [];

  for (const raw of list) {
    const ext = extname(raw.name || '') || (raw.mimeType ? EXT_BY_MIME[raw.mimeType.toLowerCase()] || '' : '');
    const safeName = sanitizeSegment(raw.name || `attachment${ext}`, `attachment${ext}`);
    const existingStored = (raw as StoredAttachmentMeta).storedFile;
    let storedFile = existingStored;
    let storageScope = (raw as StoredAttachmentMeta).storageScope;
    let storageId = (raw as StoredAttachmentMeta).storageId;

    if (!storedFile && scopeDir && (raw.contentBase64 !== undefined || raw.textContent !== undefined)) {
      try {
        mkdirSync(scopeDir, { recursive: true });
        storedFile = `${randomUUID().slice(0, 8)}-${safeName}`;
        const buf = raw.contentBase64 !== undefined
          ? Buffer.from(raw.contentBase64, 'base64')
          : Buffer.from(String(raw.textContent ?? ''), 'utf8');
        writeFileSync(join(scopeDir, storedFile), buf);
        storageScope = opts.mode;
        storageId = safeScope;
      } catch { /* fall back to metadata-only if disk write fails */ }
    }

    const itemMeta: StoredAttachmentMeta = {
      kind: raw.kind,
      name: raw.name,
      ...(raw.path !== undefined ? { path: raw.path } : {}),
      ...(raw.mimeType ? { mimeType: raw.mimeType } : {}),
      ...(raw.sizeBytes !== undefined ? { sizeBytes: raw.sizeBytes } : {}),
      ...(storedFile ? { storageScope: storageScope ?? opts.mode, storageId: storageId ?? safeScope, storedFile } : {}),
    };
    meta.push(itemMeta);
    hydrated.push({ ...raw, ...itemMeta } as HarnessAttachmentInput);
  }
  return { meta, hydrated };
}

/** Resolves a stored attachment file path safely inside the scope directory (blocks traversal). */
export function resolveStoredAttachmentPath(opts: {
  scope: string;
  scopeId: string;
  fileName: string;
  workspaceDir?: string;
  globalDbPath?: string;
}): { absPath: string; mimeType: string } | null {
  if (opts.scope !== 'project' && opts.scope !== 'impromptu') return null;
  const baseDir = resolveAttachmentsBaseDir({ scope: opts.scope, workspaceDir: opts.workspaceDir, globalDbPath: opts.globalDbPath });
  if (!baseDir) return null;
  const safeScope = sanitizeSegment(opts.scopeId, '');
  const safeFile = basename(String(opts.fileName || ''));
  if (!safeScope || !safeFile || safeFile !== opts.fileName || safeFile.includes('..')) return null;
  const scopeDir = resolve(baseDir, safeScope);
  const absPath = resolve(scopeDir, safeFile);
  const rel = relative(scopeDir, absPath);
  if (!rel || rel.startsWith('..') || rel.includes(sep) || !existsSync(absPath)) return null;
  const mimeType = MIME_BY_EXT[extname(safeFile).toLowerCase()] ?? 'application/octet-stream';
  return { absPath, mimeType };
}

/** Reads a stored attachment as base64 on demand (e.g. for follow-up LLM inspection). */
export function readStoredAttachmentBase64(opts: {
  scope: string; scopeId: string; fileName: string; workspaceDir?: string; globalDbPath?: string;
}): string | null {
  const hit = resolveStoredAttachmentPath(opts);
  if (!hit) return null;
  try { return readFileSync(hit.absPath).toString('base64'); } catch { return null; }
}
