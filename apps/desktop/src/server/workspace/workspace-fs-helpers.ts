/**
 * @fileoverview Filesystem scanning, fuzzy file search, and tech-stack manifest detection
 * helpers for {@link WorkspaceService}.
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { walkScopedWorkspaceFiles } from './workspace-scope.helper.ts';
import type { WorkspaceFolderConfig } from './workspace-settings-store.ts';

const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff',
  '.woff', '.woff2', '.ttf', '.eot', '.otf',
  '.zip', '.tar', '.gz', '.7z', '.rar', '.exe', '.dll', '.so', '.dylib', '.bin',
  '.pdf', '.db', '.sqlite', '.sqlite3', '.db-wal', '.db-shm', '.mp3', '.mp4', '.wav', '.mov', '.avi',
]);

/** Recursively scans up to `maxFiles` workspace text/source files, honoring folder inclusion/exclusion rules. */
export function scanWorkspaceFiles(rootDir: string, maxFiles: number, folders?: WorkspaceFolderConfig): string[] {
  const all = walkScopedWorkspaceFiles(rootDir, resolve(rootDir), folders, maxFiles * 3);
  return all.filter((rel) => {
    const base = basename(rel);
    const dot = base.lastIndexOf('.');
    if (dot <= 0) return true;
    return !BINARY_EXTS.has(base.slice(dot).toLowerCase());
  }).slice(0, maxFiles).sort();
}

/** Fuzzy-ranks workspace source files matching whitespace-separated query tokens. */
export function fuzzySearchWorkspaceFiles(rootDir: string, query?: string, limit = 40, maxScan = 1200, folders?: WorkspaceFolderConfig): string[] {
  const all = scanWorkspaceFiles(rootDir, maxScan, folders);
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return all.slice(0, limit);
  const tokens = q.split(/\s+/).filter(Boolean);
  const scored: Array<{ file: string; score: number }> = [];
  for (const file of all) {
    const low = file.toLowerCase(), base = basename(low);
    if (!tokens.every((t) => low.includes(t))) continue;
    const score = base.startsWith(q) ? 3 : base.includes(q) ? 2 : 1;
    scored.push({ file, score });
  }
  scored.sort((a, b) => b.score - a.score || a.file.length - b.file.length || a.file.localeCompare(b.file));
  return scored.slice(0, limit).map((s) => s.file);
}

/** Detects real tech-stack badges for a workspace directory by inspecting root manifest files. */
export function detectDirectoryStack(dirPath: string): string[] {
  const root = resolve(dirPath);
  if (!existsSync(root)) return [];
  const tags: string[] = [];
  const pkgPath = join(root, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { engines?: { node?: string }; type?: string; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
      tags.push(pkg.engines?.node ? `Node ${pkg.engines.node}` : `Node ${process.version}`);
      if (pkg.type === 'module') tags.push('ESM');
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      if (deps.react || deps.next) tags.push(deps.next ? 'Next.js' : 'React');
      if (deps.electron) tags.push('Electron');
    } catch { tags.push('Node.js'); }
  }
  if (existsSync(join(root, 'tsconfig.json')) || existsSync(join(root, 'tsconfig.base.json'))) tags.push('TypeScript');
  if (existsSync(join(root, 'Cargo.toml'))) tags.push('Rust');
  if (existsSync(join(root, 'pyproject.toml')) || existsSync(join(root, 'requirements.txt'))) tags.push('Python');
  if (existsSync(join(root, 'go.mod'))) tags.push('Go');
  if (existsSync(join(root, '.matrix', 'matrix.db'))) tags.push('SQLite');
  if (existsSync(join(root, '.matrix', 'mcp.json'))) tags.push('MCP');
  if (existsSync(join(root, 'Dockerfile')) || existsSync(join(root, 'docker-compose.yml'))) tags.push('Docker');
  if (existsSync(join(root, '.git'))) tags.push('Git');
  return tags.slice(0, 6);
}
