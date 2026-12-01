/**
 * @fileoverview Windows-safe workspace-relative POSIX path normalization and
 * canonical filesystem-casing helpers for provenance span tracking.
 */

import { realpathSync } from 'node:fs';
import path from 'node:path';

const WIN_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const toPosix = (p: string): string => p.replace(/\\/g, '/');
const stripDotSlash = (p: string): string => p.replace(/^(?:\.\/)+/, '');

function safeRealpathNative(absPath: string): string | null {
  try {
    return realpathSync.native(absPath);
  } catch {
    return null;
  }
}

function stripWorkspacePrefix(wsPath: string, targetPath: string): string | null {
  const wsPosix = toPosix(wsPath).replace(/\/+$/, '');
  const targetPosix = toPosix(targetPath);
  const caseFold =
    process.platform === 'win32' || (WIN_DRIVE_RE.test(wsPosix) && WIN_DRIVE_RE.test(targetPosix));
  const wsCmp = caseFold ? wsPosix.toLowerCase() : wsPosix;
  const targetCmp = caseFold ? targetPosix.toLowerCase() : targetPosix;
  if (targetCmp === wsCmp) return '';
  if (targetCmp.startsWith(`${wsCmp}/`)) return targetPosix.slice(wsPosix.length + 1);
  return null;
}

/**
 * Normalizes a provenance file path into a workspace-relative POSIX path.
 * Preserves `@ext/<tag>/...` anchors, handles Windows drive-letter case insensitively,
 * and canonicalizes on-disk casing via `realpathSync.native` on `win32`.
 */
export function normalizeProvenancePath(workspaceDir: string | undefined, rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  const slashed = toPosix(trimmed);
  if (slashed.startsWith('@ext/')) return slashed.replace(/\/+/g, '/');

  const wsTrimmed = workspaceDir?.trim();
  if (!wsTrimmed) return stripDotSlash(slashed);

  const isAbs = path.isAbsolute(trimmed) || WIN_DRIVE_RE.test(trimmed) || slashed.startsWith('/');
  const wsAbs = path.resolve(wsTrimmed);
  const wsReal = process.platform === 'win32' ? (safeRealpathNative(wsAbs) ?? wsAbs) : wsAbs;
  const targetAbs = isAbs ? path.resolve(trimmed) : path.resolve(wsReal, trimmed);

  if (process.platform === 'win32') {
    const targetReal = safeRealpathNative(targetAbs);
    if (targetReal) {
      const fromReal = stripWorkspacePrefix(wsReal, targetReal) ?? stripWorkspacePrefix(wsAbs, targetReal);
      if (fromReal !== null) return stripDotSlash(fromReal);
    }
  }

  const fromWs = stripWorkspacePrefix(wsReal, targetAbs) ?? stripWorkspacePrefix(wsAbs, targetAbs);
  if (fromWs !== null) return stripDotSlash(fromWs);
  if (isAbs) return stripDotSlash(toPosix(path.relative(wsReal, targetAbs)));
  return stripDotSlash(slashed);
}

/** Returns a stable comparison key, folding case on `win32` (or when `caseInsensitive`). */
export function provenancePathKey(
  filePath: string,
  caseInsensitive = process.platform === 'win32',
): string {
  const normalized = stripDotSlash(toPosix(filePath.trim()));
  return caseInsensitive ? normalized.toLowerCase() : normalized;
}
