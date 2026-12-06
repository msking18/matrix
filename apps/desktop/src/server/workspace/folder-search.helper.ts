/**
 * @fileoverview Deterministic, gitignore- and scope-aware workspace folder discovery
 * and fuzzy ranking for `@folder/` prompt mentions.
 */
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createGitignoreMatcher, IMMUTABLE_IGNORED_DIRS } from '../../../../../packages/sandbox/src/index.ts';
import { isProtectedPathOrCommand, isProtectedWorkspacePath } from '../../../../../packages/security-vault/src/index.ts';
import type { WorkspaceFolderConfig } from './workspace-settings-store.ts';

const normSeg = (s: string): string => s.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
const normReal = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
const segMatch = (relPath: string, folder: string): boolean => {
  const r = normSeg(relPath).toLowerCase(), f = normSeg(folder).toLowerCase();
  return Boolean(f) && (r === f || r.startsWith(`${f}/`));
};

function getExternalEntries(folders?: WorkspaceFolderConfig): Array<{ tag: string; root: string }> {
  const out: Array<{ tag: string; root: string }> = [], used = new Set<string>();
  for (const ext of folders?.externalFolders ?? []) {
    const root = resolve(ext);
    if (!existsSync(root)) continue;
    const base = basename(root) || 'ext';
    let tag = base, n = 1;
    while (used.has(tag.toLowerCase())) tag = `${base}-${++n}`;
    used.add(tag.toLowerCase());
    out.push({ tag, root });
  }
  return out;
}

function collectScopedDirs(
  rootAbs: string,
  maxScan: number,
  out: string[],
  prefix: string,
  folders: WorkspaceFolderConfig | undefined,
  applyRules: boolean,
): void {
  let rootReal: string;
  try {
    rootReal = realpathSync(rootAbs);
    if (!statSync(rootReal).isDirectory()) return;
  } catch { return; }

  const gitignore = createGitignoreMatcher(rootAbs);
  const visited = new Set<string>([normReal(rootReal)]);
  const excluded = folders?.excludedSubdirs ?? [];
  const included = folders?.includedSubdirs ?? [];
  const queue: string[] = [rootReal];

  for (let qi = 0; qi < queue.length && out.length < maxScan; qi += 1) {
    const dirAbs = queue[qi]!;
    let entries;
    try { entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { continue; }
    for (const entry of entries) {
      if (out.length >= maxScan) break;
      if (IMMUTABLE_IGNORED_DIRS.has(entry.name)) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      try {
        const childPath = join(dirAbs, entry.name);
        const childReal = realpathSync(childPath);
        if (!statSync(childReal).isDirectory()) continue;
        const rel = relative(rootReal, childReal).split(sep).join('/');
        if (!rel || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) continue;
        if (isProtectedWorkspacePath(childPath, rootAbs).blocked || isProtectedWorkspacePath(childReal, rootReal).blocked) continue;
        const realKey = normReal(childReal);
        if (visited.has(realKey)) continue;
        if (gitignore.isIgnored(rel, true)) continue;
        let emitSelf = true;
        if (applyRules) {
          if (excluded.some((ex) => segMatch(rel, ex))) continue;
          if (included.length > 0) {
            const inIncluded = included.some((inc) => segMatch(rel, inc));
            const isAncestor = included.some((inc) => segMatch(inc, rel));
            if (!inIncluded && !isAncestor) continue;
            emitSelf = inIncluded;
          }
        }
        visited.add(realKey);
        if (emitSelf) out.push(prefix ? `${prefix}/${rel}` : rel);
        queue.push(childReal);
      } catch { /* skip broken symlinks or unreadable dirs */ }
    }
  }
}

/** Scans workspace and external folders in deterministic BFS order up to `maxScan`. */
export function scanWorkspaceFolders(
  rootDir: string,
  maxScan = 1200,
  folders?: WorkspaceFolderConfig,
): string[] {
  if (!rootDir || maxScan <= 0 || !existsSync(rootDir)) return [];
  const out: string[] = [];
  collectScopedDirs(resolve(rootDir), maxScan, out, '', folders, true);
  for (const { tag, root } of getExternalEntries(folders)) {
    if (out.length >= maxScan) break;
    try {
      const extReal = realpathSync(root);
      if (!statSync(extReal).isDirectory() || isProtectedPathOrCommand(extReal).blocked) continue;
      out.push(`@ext/${tag}`);
      if (out.length < maxScan) collectScopedDirs(root, maxScan, out, `@ext/${tag}`, folders, false);
    } catch { /* skip unreadable external folder */ }
  }
  return out.sort();
}

/**
 * Fuzzy-ranks workspace folders matching whitespace-separated query tokens.
 * Returns POSIX-normalized relative folder paths (no leading `./`, no trailing `/`).
 */
export function fuzzySearchWorkspaceFolders(
  rootDir: string,
  query: string,
  limit = 40,
  maxScan = 1200,
  folders?: WorkspaceFolderConfig,
): string[] {
  const all = scanWorkspaceFolders(rootDir, maxScan, folders);
  const q = normSeg(String(query ?? '')).toLowerCase();
  if (!q) return all.slice(0, limit);
  const tokens = q.split(/\s+/).filter(Boolean);
  const scored: Array<{ folder: string; score: number }> = [];
  for (const folder of all) {
    const low = folder.toLowerCase(), base = basename(low);
    if (!tokens.every((t) => low.includes(t))) continue;
    const score = base.startsWith(q) ? 3 : base.includes(q) ? 2 : 1;
    scored.push({ folder, score });
  }
  scored.sort((a, b) => b.score - a.score || a.folder.length - b.folder.length || a.folder.localeCompare(b.folder));
  return scored.slice(0, limit).map((s) => s.folder);
}
