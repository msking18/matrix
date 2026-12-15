/**
 * @fileoverview Scoped workspace + external folder path resolution, inclusion/exclusion
 * filtering, and subdirectory discovery for agent tools and file indexing.
 */
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { assertWritableWorkspacePath } from '../../../../../packages/sandbox/src/index.ts';
import { isProtectedPathOrCommand, isProtectedWorkspacePath } from '../../../../../packages/security-vault/src/index.ts';
import type { WorkspaceFolderConfig } from './workspace-settings-store.ts';

const IMMUTABLE_IGNORED = new Set(['.git', 'node_modules', '.matrix']);
const MATRIX_CUSTOMIZATION_RE = /^\.matrix\/(?:rules|skills|macros|automations|plugins)(?:\/|$)/i;
const isImmutableIgnoredRel = (relPosix: string): boolean => {
  const norm = normSeg(relPosix);
  if (MATRIX_CUSTOMIZATION_RE.test(norm)) return false;
  return norm.split('/').some((s) => IMMUTABLE_IGNORED.has(s));
};
const normSeg = (s: string): string => s.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
const segMatch = (relPath: string, folder: string): boolean => {
  const r = normSeg(relPath).toLowerCase(), f = normSeg(folder).toLowerCase();
  return Boolean(f) && (r === f || r.startsWith(`${f}/`));
};

/** Lists relative subdirectories in `rootDir` up to `maxDepth` for Workspace Settings UI. */
export function listWorkspaceSubdirs(rootDir: string, maxDepth = 2): string[] {
  if (!rootDir || !existsSync(rootDir)) return [];
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth || out.length >= 120) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory() || IMMUTABLE_IGNORED.has(e.name)) continue;
      const full = join(dir, e.name), rel = relative(rootDir, full).replace(/\\/g, '/');
      out.push(rel);
      walk(full, depth + 1);
    }
  };
  walk(resolve(rootDir), 1);
  return out;
}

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

/** Lists attached external folder virtual `@ext/<tag>` aliases paired with their resolved OS root paths. */
export function listExternalFolderEntries(folders?: WorkspaceFolderConfig): Array<{ tag: string; root: string }> {
  return getExternalEntries(folders);
}

function findExternalRoot(rawPath: string, folders?: WorkspaceFolderConfig): { root: string; rel: string; tag: string } | null {
  const entries = getExternalEntries(folders);
  if (!entries.length) return null;
  if (rawPath.startsWith('@ext/')) {
    const rest = rawPath.slice(5);
    const slash = rest.indexOf('/');
    const tag = slash >= 0 ? rest.slice(0, slash) : rest;
    const sub = slash >= 0 ? rest.slice(slash + 1) : '.';
    const hit = entries.find((e) => e.tag.toLowerCase() === tag.toLowerCase());
    if (hit) return { root: hit.root, rel: sub || '.', tag: hit.tag };
  }
  if (isAbsolute(rawPath)) {
    const abs = resolve(rawPath);
    for (const e of entries) {
      const rel = relative(e.root, abs);
      if (!rel.startsWith('..') && !isAbsolute(rel)) return { root: e.root, rel: rel || '.', tag: e.tag };
    }
  }
  return null;
}

function checkFolderRules(relPosix: string, folders?: WorkspaceFolderConfig, allowRoot = false): void {
  const norm = normSeg(relPosix);
  if (norm && norm !== '.') {
    if (isImmutableIgnoredRel(norm)) throw new Error(`Access to ignored directory in "${relPosix}" is forbidden.`);
    for (const ex of folders?.excludedSubdirs ?? []) {
      if (segMatch(norm, ex)) throw new Error(`Path "${relPosix}" is excluded by workspace folder settings.`);
    }
    const inc = folders?.includedSubdirs ?? [];
    if (inc.length > 0 && !inc.some((i) => segMatch(norm, i) || segMatch(i, norm))) {
      throw new Error(`Path "${relPosix}" is outside included workspace folders.`);
    }
  } else if (!allowRoot && (folders?.includedSubdirs?.length ?? 0) > 0) {
    return;
  }
}

/** Resolves a readable file/directory inside workspace or configured external folders. */
export function resolveScopedReadPath(workspaceDir: string, rawPath: string, folders?: WorkspaceFolderConfig): { abs: string; rel: string; externalRoot?: string } {
  const extMatch = findExternalRoot(rawPath, folders);
  const baseRoot = extMatch ? extMatch.root : resolve(workspaceDir);
  const targetRel = extMatch ? extMatch.rel : (rawPath || '.');
  const realRoot = realpathSync(baseRoot), abs = resolve(baseRoot, targetRel), relCheck = relative(baseRoot, abs);
  if (relCheck.startsWith('..') || isAbsolute(relCheck)) throw new Error(`Path "${rawPath}" escapes workspace directory.`);
  if (!existsSync(abs)) throw new Error(`Path not found: "${rawPath}"`);
  const realTarget = realpathSync(abs), realRel = relative(realRoot, realTarget), posixRel = realRel.split(sep).join('/') || '.';
  if (realRel.startsWith('..') || isAbsolute(realRel)) throw new Error(`Path "${rawPath}" resolves outside workspace directory.`);
  if (isProtectedWorkspacePath(abs, baseRoot).blocked || isProtectedWorkspacePath(realTarget, realRoot).blocked) throw new Error(`Access denied for protected path "${rawPath}".`);
  if (!extMatch) checkFolderRules(posixRel, folders, true);
  else if (posixRel.split('/').some((s) => IMMUTABLE_IGNORED.has(s))) throw new Error(`Access to ignored directory in "${rawPath}" is forbidden.`);
  return { abs: realTarget, rel: extMatch ? `@ext/${extMatch.tag}/${posixRel}` : posixRel, ...(extMatch ? { externalRoot: baseRoot } : {}) };
}

/** Resolves a writable file inside workspace or configured external folders with full sandbox guards. */
export function resolveScopedWritePath(workspaceDir: string, rawPath: string, folders?: WorkspaceFolderConfig): { abs: string; rel: string; baseRoot: string } {
  const extMatch = findExternalRoot(rawPath, folders);
  const baseRoot = extMatch ? extMatch.root : resolve(workspaceDir);
  const targetRel = extMatch ? extMatch.rel : rawPath;
  const abs = assertWritableWorkspacePath(baseRoot, targetRel);
  const relPosix = relative(baseRoot, abs).split(sep).join('/');
  if (!relPosix || relPosix === '.') throw new Error('Cannot target workspace root directory.');
  if (!extMatch) {
    for (const ex of folders?.excludedSubdirs ?? []) if (segMatch(relPosix, ex)) throw new Error(`Path "${relPosix}" is excluded by workspace folder settings.`);
    const inc = folders?.includedSubdirs ?? [];
    if (inc.length > 0 && !inc.some((i) => segMatch(relPosix, i))) throw new Error(`Path "${relPosix}" is outside included workspace folders.`);
  }
  return { abs, rel: extMatch ? `@ext/${extMatch.tag}/${relPosix}` : relPosix, baseRoot };
}

/** Walks workspace files respecting `includedSubdirs` / `excludedSubdirs` and `externalFolders`. */
export function walkScopedWorkspaceFiles(
  workspaceDir: string, startDirAbs: string, folders: WorkspaceFolderConfig | undefined, limit: number, prefix = '',
): string[] {
  const out: string[] = [];
  const rootReal = realpathSync(resolve(workspaceDir));
  const walk = (dirAbs: string, curRootReal: string, pfx: string, applyRules: boolean): void => {
    if (out.length >= limit) return;
    let entries;
    try { entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { return; }
    for (const entry of entries) {
      if (out.length >= limit || IMMUTABLE_IGNORED.has(entry.name)) continue;
      try {
        const childReal = realpathSync(join(dirAbs, entry.name)), rel = relative(curRootReal, childReal).split(sep).join('/');
        if (rel.startsWith('..') || isAbsolute(rel)) continue;
        if (applyRules) {
          if ((folders?.excludedSubdirs ?? []).some((ex) => segMatch(rel, ex))) continue;
          const inc = folders?.includedSubdirs ?? [];
          if (inc.length > 0 && !inc.some((i) => segMatch(rel, i) || (entry.isDirectory() && segMatch(i, rel)))) continue;
        }
        if (entry.isDirectory()) walk(childReal, curRootReal, pfx, applyRules);
        else if (entry.isFile()) out.push(pfx ? `${pfx}/${rel}` : rel);
      } catch { /* skip broken symlinks */ }
    }
  };
  walk(startDirAbs, rootReal, prefix, !prefix);
  if (!prefix && resolve(startDirAbs) === resolve(workspaceDir)) {
    for (const { tag, root } of getExternalEntries(folders)) {
      if (out.length >= limit) break;
      try { walk(realpathSync(root), realpathSync(root), `@ext/${tag}`, false); } catch { /* skip */ }
    }
  }
  return out;
}
