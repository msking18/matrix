/**
 * @fileoverview Deterministic ASCII folder tree + file-summary hydrator for `@folder/`
 * prompt mentions (strictly structure-only: never reads or dumps file contents).
 */
import { readdirSync, realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createGitignoreMatcher, IMMUTABLE_IGNORED_DIRS, type GitignoreMatcher } from '../../../../../../packages/sandbox/src/index.ts';
import { isProtectedWorkspacePath } from '../../../../../../packages/security-vault/src/index.ts';
import { resolveScopedReadPath } from '../../workspace/workspace-scope.helper.ts';
import type { WorkspaceFolderConfig } from '../../workspace/workspace-settings-store.ts';

/** Budget options controlling depth, entry count, and character caps during folder hydration. */
export interface FolderHydrationOptions {
  maxFolders?: number; maxDepth?: number; maxEntries?: number; maxCharsPerFolder?: number; maxTotalChars?: number;
}
interface ChildItem { name: string; abs: string; isDir: boolean; size: number }

const DEFAULT_OPTS: Required<FolderHydrationOptions> = {
  maxFolders: 4, maxDepth: 4, maxEntries: 180, maxCharsPerFolder: 10_000, maxTotalChars: 20_000,
};
const normSeg = (s: string): string => s.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
const normReal = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
const segMatch = (relPath: string, folder: string): boolean => {
  const r = normSeg(relPath).replace(/^\/+/, '').toLowerCase(), f = normSeg(folder).replace(/^\/+/, '').toLowerCase();
  return Boolean(f) && (r === f || r.startsWith(`${f}/`));
};
const formatBytes = (b: number): string => (
  b < 1024 ? `${b} B` : b < 1024 * 1024 ? `${(b / 1024).toFixed(1)} KB` : `${(b / (1024 * 1024)).toFixed(1)} MB`
);

/** Splits mentioned paths into files vs folders, routing any directory accidentally in `filePaths` to `folders`. */
export function partitionFileAndFolderPaths(
  workspaceDir: string | undefined, filePaths: string[] | undefined,
  folderPaths: string[] | undefined, foldersConfig?: WorkspaceFolderConfig,
): { files: string[]; folders: string[] } {
  const files: string[] = [], folders: string[] = [], seenF = new Set<string>(), seenD = new Set<string>();
  const addFolder = (raw: string): void => {
    const clean = normSeg(raw) || (raw.trim() === '.' ? '.' : '');
    if (clean && !seenD.has(clean)) { seenD.add(clean); folders.push(clean); }
  };
  for (const fp of folderPaths ?? []) addFolder(fp);
  for (const raw of filePaths ?? []) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let isDir = /[\\/]+$/.test(trimmed);
    if (!isDir && workspaceDir) {
      try { isDir = statSync(resolveScopedReadPath(workspaceDir, normSeg(trimmed) || '.', foldersConfig).abs).isDirectory(); } catch { /* file */ }
    }
    if (isDir) { addFolder(trimmed); continue; }
    const clean = normSeg(trimmed);
    if (clean && !seenF.has(clean)) { seenF.add(clean); files.push(clean); }
  }
  return { files, folders };
}

function buildFolderBlock(
  targetAbs: string, scopedRel: string, baseRoot: string, gitignore: GitignoreMatcher,
  foldersConfig: WorkspaceFolderConfig | undefined, applyRules: boolean,
  opts: Required<FolderHydrationOptions>, charBudget: number,
): string | null {
  if (charBudget < 80) return null;
  const baseRootReal = realpathSync(baseRoot), visited = new Set<string>([normReal(targetAbs)]);
  const excluded = foldersConfig?.excludedSubdirs ?? [], included = foldersConfig?.includedSubdirs ?? [];
  const lines: string[] = [], extCounts = new Map<string, number>();
  let fileCount = 0, dirCount = 0, shown = 0, truncated = 0;

  const listChildren = (dirAbs: string): ChildItem[] => {
    let entries;
    try { entries = readdirSync(dirAbs, { withFileTypes: true }); } catch { return []; }
    const valid: ChildItem[] = [];
    for (const entry of entries) {
      if (IMMUTABLE_IGNORED_DIRS.has(entry.name)) continue;
      try {
        const childPath = join(dirAbs, entry.name), childReal = realpathSync(childPath);
        const rel = relative(baseRootReal, childReal).split(sep).join('/');
        if (!rel || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) continue;
        if (isProtectedWorkspacePath(childPath, baseRootReal).blocked || isProtectedWorkspacePath(childReal, baseRootReal).blocked) continue;
        const st = statSync(childReal), isDir = st.isDirectory();
        if ((!isDir && !st.isFile()) || gitignore.isIgnored(rel, isDir)) continue;
        if (applyRules && (excluded.some((ex) => segMatch(rel, ex)) || (included.length > 0 && !included.some((inc) => segMatch(rel, inc) || (isDir && segMatch(inc, rel)))))) continue;
        valid.push({ name: entry.name, abs: childReal, isDir, size: st.size });
      } catch { /* skip broken symlinks or unreadable entries */ }
    }
    return valid.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name)));
  };

  const walk = (dirAbs: string, depth: number, prefix: string): void => {
    const children = listChildren(dirAbs);
    if (depth > opts.maxDepth) { truncated += children.length; return; }
    for (let i = 0; i < children.length; i += 1) {
      const item = children[i]!;
      if (shown >= opts.maxEntries) { truncated += 1; continue; }
      const isLast = i === children.length - 1, conn = isLast ? '└── ' : '├── ';
      shown += 1;
      if (item.isDir) {
        dirCount += 1;
        lines.push(`${prefix}${conn}${item.name}/`);
        const key = normReal(item.abs);
        if (!visited.has(key)) { visited.add(key); walk(item.abs, depth + 1, prefix + (isLast ? '    ' : '│   ')); }
      } else {
        fileCount += 1;
        const ext = extname(item.name).toLowerCase() || '(no ext)';
        extCounts.set(ext, (extCounts.get(ext) ?? 0) + 1);
        lines.push(`${prefix}${conn}${item.name} (${formatBytes(item.size)})`);
      }
    }
  };

  walk(targetAbs, 1, '');
  const topExts = [...extCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 8);
  const extPart = topExts.length ? ` (extensions: ${topExts.map(([e, c]) => `${e}: ${c}`).join(', ')})` : '';
  const header = `### @folder ${scopedRel}/\nSummary: ${fileCount} files, ${dirCount} dirs${extPart}${truncated > 0 ? `, truncated ${truncated} entries` : ''}\n\`\`\`text\n`;
  const footer = '\n```', bodyLines = lines.length ? lines : ['(empty directory)'];
  const full = `${header}${bodyLines.join('\n')}${footer}`;
  if (full.length <= charBudget) return full;
  const marker = '… (truncated for char budget)', maxBody = charBudget - header.length - footer.length - marker.length - 1;
  if (maxBody <= 0) return `${header}${marker}${footer}`.slice(0, charBudget);
  const kept: string[] = [];
  for (let i = 0, used = 0; i < bodyLines.length; i += 1) {
    const add = (kept.length ? 1 : 0) + bodyLines[i]!.length;
    if (used + add > maxBody) break;
    kept.push(bodyLines[i]!); used += add;
  }
  return `${header}${[...kept, marker].join('\n')}${footer}`;
}

/** Hydrates up to `maxFolders` mentioned folders into bounded ASCII tree + summary markdown blocks. */
export function hydrateMentionedFolders(
  workspaceDir: string, folderPaths: string[] | undefined, foldersConfig?: WorkspaceFolderConfig, opts?: FolderHydrationOptions,
): string[] {
  const cfg: Required<FolderHydrationOptions> = { ...DEFAULT_OPTS, ...opts };
  if (!workspaceDir || !folderPaths?.length || cfg.maxFolders <= 0 || cfg.maxTotalChars <= 0) return [];
  const matchers = new Map<string, GitignoreMatcher>(), seenAbs = new Set<string>(), blocks: string[] = [];
  let remaining = cfg.maxTotalChars;
  for (const raw of folderPaths) {
    if (blocks.length >= cfg.maxFolders || remaining < 80) break;
    try {
      const resolved = resolveScopedReadPath(workspaceDir, normSeg(raw) || '.', foldersConfig);
      if (!statSync(resolved.abs).isDirectory()) continue;
      const absKey = normReal(resolved.abs);
      if (seenAbs.has(absKey)) continue;
      seenAbs.add(absKey);
      const baseRoot = resolved.externalRoot ?? resolve(workspaceDir);
      const matcher = matchers.get(baseRoot) ?? createGitignoreMatcher(baseRoot);
      matchers.set(baseRoot, matcher);
      const scopedRel = resolved.rel.endsWith('/.') ? resolved.rel.slice(0, -2) : resolved.rel;
      const sepCost = blocks.length ? 2 : 0;
      const block = buildFolderBlock(resolved.abs, scopedRel, baseRoot, matcher, foldersConfig, !resolved.externalRoot, cfg, Math.min(cfg.maxCharsPerFolder, remaining - sepCost));
      if (block) { blocks.push(block); remaining -= block.length + sepCost; }
    } catch { /* skip unscoped, missing, or non-directory paths */ }
  }
  return blocks;
}
