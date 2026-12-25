/**
 * @fileoverview Lazy, multi-folder, gitignore-aware directory tree lister for the Inspector Files explorer.
 * Supports primary workspace root, attached `@ext/<tag>` external folders, `.matrix/` visibility,
 * single-child folder compaction, and strict symlink/vault containment.
 */
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createGitignoreMatcher } from '../../../../../packages/sandbox/src/index.ts';
import { isProtectedPathOrCommand, isProtectedWorkspacePath } from '../../../../../packages/security-vault/src/index.ts';
import { listExternalFolderEntries } from './workspace-scope.helper.ts';
import type { WorkspaceFolderConfig } from './workspace-settings-store.ts';

export interface WorkspaceTreeRoot {
  id: string;
  label: string;
  prefix: string;
  isExternal: boolean;
  absPath: string;
}

export interface WorkspaceTreeEntry {
  name: string;
  path: string;
  kind: 'file' | 'dir';
  hasChildren?: boolean;
  compactLabel?: string;
  compactPath?: string;
  isHidden?: boolean;
}

export interface WorkspaceTreeResult {
  roots: WorkspaceTreeRoot[];
  path: string;
  entries: WorkspaceTreeEntry[];
}

const NOISE_DIRS = new Set([
  'node_modules', 'dist', 'build', '.next', '.nuxt', '.svelte-kit',
  '__pycache__', '.venv', 'venv', 'target', 'coverage', '.cache',
]);
const MATRIX_INTERNAL = new Set(['matrix.db', 'matrix.db-wal', 'matrix.db-shm', 'checkpoints', 'tmp']);
const normSeg = (s: string): string => s.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
const segMatch = (relPath: string, folder: string): boolean => {
  const r = normSeg(relPath).toLowerCase(), f = normSeg(folder).toLowerCase();
  return Boolean(f) && (r === f || r.startsWith(`${f}/`));
};

function buildRoots(workspaceDir: string, folders?: WorkspaceFolderConfig): WorkspaceTreeRoot[] {
  const rootAbs = resolve(workspaceDir);
  const roots: WorkspaceTreeRoot[] = [{
    id: 'root',
    label: basename(rootAbs) || 'workspace',
    prefix: '',
    isExternal: false,
    absPath: rootAbs,
  }];
  for (const ext of listExternalFolderEntries(folders)) {
    try {
      const extReal = realpathSync(ext.root);
      if (!statSync(extReal).isDirectory() || isProtectedPathOrCommand(extReal).blocked) continue;
      roots.push({ id: `@ext/${ext.tag}`, label: ext.tag, prefix: `@ext/${ext.tag}`, isExternal: true, absPath: ext.root });
    } catch { /* skip unreadable external folder */ }
  }
  return roots;
}

function resolveTreeTarget(workspaceDir: string, rawDir: string, folders?: WorkspaceFolderConfig): {
  baseRoot: string; baseReal: string; targetAbs: string; targetReal: string; prefix: string; subRel: string; isExternal: boolean;
} {
  const clean = normSeg(rawDir);
  let baseRoot = resolve(workspaceDir);
  let prefix = '';
  let subRaw = clean === '.' ? '' : clean;
  let isExternal = false;

  if (clean.startsWith('@ext/')) {
    const rest = clean.slice(5);
    const slash = rest.indexOf('/');
    const tag = slash >= 0 ? rest.slice(0, slash) : rest;
    const sub = slash >= 0 ? rest.slice(slash + 1) : '';
    const hit = listExternalFolderEntries(folders).find((e) => e.tag.toLowerCase() === tag.toLowerCase());
    if (!hit) throw new Error(`External folder not found: @ext/${tag}`);
    baseRoot = resolve(hit.root);
    prefix = `@ext/${hit.tag}`;
    subRaw = sub;
    isExternal = true;
  }

  const baseReal = realpathSync(baseRoot);
  const targetAbs = resolve(baseRoot, subRaw || '.');
  const relCheck = relative(baseRoot, targetAbs);
  if (relCheck.startsWith('..') || isAbsolute(relCheck)) {
    throw new Error(`Access denied: path "${rawDir}" escapes root directory`);
  }
  if (!existsSync(targetAbs)) throw new Error(`Directory not found: "${rawDir}"`);
  if (!statSync(targetAbs).isDirectory()) throw new Error(`Path is not a directory: "${rawDir}"`);

  const targetReal = realpathSync(targetAbs);
  const realRel = relative(baseReal, targetReal);
  if (realRel.startsWith('..') || isAbsolute(realRel)) {
    throw new Error(`Access denied: symlink escapes root directory`);
  }
  if (isProtectedWorkspacePath(targetAbs, baseRoot).blocked || isProtectedWorkspacePath(targetReal, baseReal).blocked) {
    const isMatrixDir = !isExternal && (clean === '.matrix' || clean.startsWith('.matrix/'))
      && !MATRIX_INTERNAL.has(clean.split('/')[1]?.toLowerCase() || '');
    if (!isMatrixDir) throw new Error(`Access denied for protected directory "${rawDir}"`);
  }
  const subRel = realRel.split(sep).join('/');
  return { baseRoot, baseReal, targetAbs, targetReal, prefix, subRel: subRel === '.' ? '' : subRel, isExternal };
}

function classifyChild(
  name: string,
  relPosix: string,
  isDir: boolean,
  parentIsMatrixRoot: boolean,
  gitignore: ReturnType<typeof createGitignoreMatcher>,
  folders: WorkspaceFolderConfig | undefined,
  applyRules: boolean,
  showHidden: boolean,
): { visible: boolean; isHidden: boolean } {
  if (name === '.git') return { visible: false, isHidden: true };
  if (isDir && NOISE_DIRS.has(name)) return { visible: false, isHidden: true };
  if (parentIsMatrixRoot && MATRIX_INTERNAL.has(name)) return { visible: false, isHidden: true };

  const inMatrix = parentIsMatrixRoot || relPosix === '.matrix' || relPosix.startsWith('.matrix/');
  const isMatrixTop = relPosix === '.matrix' && isDir;
  if (name.startsWith('.')) {
    if (!showHidden) return { visible: false, isHidden: true };
    return { visible: true, isHidden: name !== '.matrix' };
  }
  if (!isMatrixTop && !inMatrix && gitignore.isIgnored(relPosix, isDir)) return { visible: false, isHidden: true };

  if (applyRules && !isMatrixTop && !inMatrix) {
    const excluded = folders?.excludedSubdirs ?? [];
    if (excluded.some((ex) => segMatch(relPosix, ex))) return { visible: false, isHidden: true };
    const included = folders?.includedSubdirs ?? [];
    if (included.length > 0) {
      const match = included.some((inc) => segMatch(relPosix, inc) || (isDir && segMatch(inc, relPosix)));
      if (!match) return { visible: false, isHidden: true };
    }
  }

  return { visible: true, isHidden: false };
}

function compactDirChain(
  startAbs: string,
  startRel: string,
  startName: string,
  gitignore: ReturnType<typeof createGitignoreMatcher>,
  folders: WorkspaceFolderConfig | undefined,
  applyRules: boolean,
  showHidden: boolean,
): { label: string; rel: string; hasChildren: boolean } {
  let curAbs = startAbs, curRel = startRel, label = startName;
  const maxDepth = startName === '.matrix' ? 0 : 4;
  for (let depth = 0; depth < maxDepth; depth += 1) {
    let raw;
    try { raw = readdirSync(curAbs, { withFileTypes: true }); } catch { return { label, rel: curRel, hasChildren: false }; }
    const vis: Array<{ name: string; rel: string; isDir: boolean }> = [];
    for (const e of raw) {
      if (e.name === '.git') continue;
      const isDir = e.isDirectory();
      if (!isDir && !e.isFile()) continue;
      const childRel = curRel ? `${curRel}/${e.name}` : e.name;
      const c = classifyChild(e.name, childRel, isDir, curRel === '.matrix', gitignore, folders, applyRules, showHidden);
      if (c.visible) vis.push({ name: e.name, rel: childRel, isDir });
    }
    if (vis.length === 0) return { label, rel: curRel, hasChildren: false };
    if (vis.length === 1 && vis[0]!.isDir) {
      curAbs = join(curAbs, vis[0]!.name);
      curRel = vis[0]!.rel;
      label = `${label} / ${vis[0]!.name}`;
      continue;
    }
    return { label, rel: curRel, hasChildren: true };
  }
  let hasChildren = false;
  try {
    hasChildren = readdirSync(curAbs, { withFileTypes: true }).some((e) => {
      if (e.name === '.git') return false;
      const childRel = curRel ? `${curRel}/${e.name}` : e.name;
      return classifyChild(e.name, childRel, e.isDirectory(), curRel === '.matrix', gitignore, folders, applyRules, showHidden).visible;
    });
  } catch { hasChildren = false; }
  return { label, rel: curRel, hasChildren };
}

/** Lists direct children for a workspace or `@ext/<tag>` directory with optional compaction and dotfiles toggle. */
export function listWorkspaceTree(
  workspaceDir: string,
  opts: { dirPath?: string; showHidden?: boolean; compact?: boolean } = {},
  folders?: WorkspaceFolderConfig,
): WorkspaceTreeResult {
  if (!workspaceDir?.trim() || !existsSync(workspaceDir)) return { roots: [], path: '', entries: [] };
  if (workspaceDir.includes('\0') || String(opts.dirPath || '').includes('\0')) {
    throw new Error('Invalid null byte in directory path');
  }
  const showHidden = opts.showHidden !== false;
  const compact = opts.compact !== false;
  const roots = buildRoots(workspaceDir, folders);
  const t = resolveTreeTarget(workspaceDir, opts.dirPath || '', folders);
  const applyRules = !t.isExternal;
  const gitignore = createGitignoreMatcher(t.baseRoot);
  const parentIsMatrixRoot = t.subRel === '.matrix';
  const rawEntries = readdirSync(t.targetReal, { withFileTypes: true });
  const entries: WorkspaceTreeEntry[] = [];

  for (const dirent of rawEntries) {
    if (dirent.name === '.git') continue;
    const childAbs = join(t.targetReal, dirent.name);
    let isDir = dirent.isDirectory();
    let isFile = dirent.isFile();
    if (dirent.isSymbolicLink()) {
      try {
        const st = statSync(childAbs);
        isDir = st.isDirectory();
        isFile = st.isFile();
      } catch { continue; }
    }
    if (!isDir && !isFile) continue;
    const childRel = t.subRel ? `${t.subRel}/${dirent.name}` : dirent.name;
    const { visible, isHidden } = classifyChild(dirent.name, childRel, isDir, parentIsMatrixRoot, gitignore, folders, applyRules, showHidden);
    if (!visible) continue;
    const isSafeMatrixChild = !t.isExternal && (childRel === '.matrix' || (childRel.startsWith('.matrix/') && !MATRIX_INTERNAL.has(childRel.split('/')[1]?.toLowerCase() || '')));
    const isDotEnvName = showHidden && isFile && /^\.env(?:\.|$)/i.test(dirent.name);
    if (!isSafeMatrixChild && !isDotEnvName && isProtectedWorkspacePath(childAbs, t.baseReal).blocked) continue;

    const fullPath = t.prefix ? `${t.prefix}/${childRel}` : childRel;
    if (isDir && compact) {
      const chain = compactDirChain(childAbs, childRel, dirent.name, gitignore, folders, applyRules, showHidden);
      const compactPath = t.prefix ? `${t.prefix}/${chain.rel}` : chain.rel;
      entries.push({
        name: dirent.name,
        path: fullPath,
        kind: 'dir',
        hasChildren: chain.hasChildren,
        ...(chain.rel !== childRel ? { compactLabel: chain.label, compactPath } : {}),
        ...(isHidden ? { isHidden: true } : {}),
      });
    } else if (isDir) {
      let hasChildren = false;
      try { hasChildren = readdirSync(childAbs).some((n) => n !== '.git'); } catch { hasChildren = false; }
      entries.push({ name: dirent.name, path: fullPath, kind: 'dir', hasChildren, ...(isHidden ? { isHidden: true } : {}) });
    } else {
      entries.push({ name: dirent.name, path: fullPath, kind: 'file', ...(isHidden ? { isHidden: true } : {}) });
    }
  }

  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });

  const outPath = t.prefix ? (t.subRel ? `${t.prefix}/${t.subRel}` : t.prefix) : t.subRel;
  return { roots, path: outPath, entries };
}
