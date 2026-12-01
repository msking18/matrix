/**
 * @fileoverview `.ag-memory-mcp` v3.2.0 store path resolution supporting `AG_MEMORY_DATA_DIR`,
 * hashed `<slug>-<hash12>.db` stores, `projects_index.json`, and legacy workspace DBs.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';

interface ProjectsIndexFile {
  projects?: Record<string, { storeKey?: string; canonicalPath?: string; aliases?: string[]; dbFile?: string }>;
}

/** Result returned by {@link resolveAgMemoryStore}. */
export interface AgMemoryStoreResolution {
  dbPath: string | null;
  expectedStorePath: string;
  storeKey: string;
}

function safeRealpath(targetPath: string): string {
  const resolved = resolve(targetPath);
  try {
    return (realpathSync.native ?? realpathSync)(resolved);
  } catch {
    return resolved;
  }
}

function normalizeForHash(canonicalPath: string): string {
  const trimmed = canonicalPath.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? trimmed.toLowerCase() : canonicalPath.replace(/\/+$/, '');
}

function normalizeForCompare(targetPath: string): string {
  const slashed = targetPath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
}

function computeStoreKey(canonicalPath: string): string {
  const hashKey = createHash('sha256').update(normalizeForHash(canonicalPath)).digest('hex').slice(0, 12);
  const baseName = basename(canonicalPath) || 'root';
  const slug =
    baseName.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) ||
    'project';
  return `${slug}-${hashKey}`;
}

function resolveIndexedDbFile(dataRoot: string, dbFile: string): string | null {
  const trimmed = dbFile.trim();
  if (!trimmed) return null;
  if (isAbsolute(trimmed)) return existsSync(trimmed) ? trimmed : null;
  const inStores = join(dataRoot, 'stores', trimmed);
  if (existsSync(inStores)) return inStores;
  const inRoot = join(dataRoot, trimmed);
  return existsSync(inRoot) ? inRoot : null;
}

function findInProjectsIndex(dataRoot: string, canonicalPath: string, resolvedWorkspace: string): string | null {
  const indexPath = join(dataRoot, 'stores', 'projects_index.json');
  if (!existsSync(indexPath)) return null;
  let parsed: ProjectsIndexFile;
  try {
    parsed = JSON.parse(readFileSync(indexPath, 'utf8')) as ProjectsIndexFile;
  } catch {
    return null;
  }
  const projects = parsed?.projects;
  if (!projects || typeof projects !== 'object') return null;

  const targetCanonical = normalizeForCompare(canonicalPath);
  const targetResolved = normalizeForCompare(resolvedWorkspace);
  for (const [key, entry] of Object.entries(projects)) {
    if (!entry) continue;
    const dbFile = typeof entry.dbFile === 'string' && entry.dbFile.trim() ? entry.dbFile : (typeof entry.storeKey === 'string' ? `${entry.storeKey}.db` : `${key}.db`);
    const candidates = [
      ...(typeof entry.canonicalPath === 'string' ? [entry.canonicalPath] : []),
      ...(Array.isArray(entry.aliases) ? entry.aliases.filter((a): a is string => typeof a === 'string') : []),
    ];
    const matched = candidates.some((cand) => {
      const norm = normalizeForCompare(cand);
      const realNorm = normalizeForCompare(safeRealpath(cand));
      return norm === targetCanonical || norm === targetResolved || realNorm === targetCanonical;
    });
    if (!matched) continue;
    const resolvedDb = resolveIndexedDbFile(dataRoot, dbFile);
    if (resolvedDb) return resolvedDb;
  }
  return null;
}

/** Returns the active `.ag-memory-mcp` data root (`overrideDir` -> `AG_MEMORY_DATA_DIR` -> `~/.ag-memory-mcp`). */
export function getAgMemoryDataRoot(overrideDir?: string): string {
  const chosen = overrideDir?.trim() || process.env.AG_MEMORY_DATA_DIR?.trim() || join(homedir(), '.ag-memory-mcp');
  return resolve(chosen);
}

/** Resolves the `.ag-memory-mcp` global knowledge graph SQLite path (`global.db`). */
export function resolveGlobalMemoryDbPath(options?: { dataRoot?: string; globalDbPath?: string }): string {
  const explicit = options?.globalDbPath?.trim();
  return explicit ? resolve(explicit) : join(getAgMemoryDataRoot(options?.dataRoot), 'global.db');
}

/** Resolves the project's `.ag-memory-mcp` SQLite DB path and derived store key metadata (v3.3 precedence: index -> path hash -> legacy). */
export function resolveAgMemoryStore(workspaceDir: string, dataRoot?: string): AgMemoryStoreResolution {
  const root = getAgMemoryDataRoot(dataRoot);
  const resolvedWorkspace = resolve(workspaceDir);
  const canonicalPath = safeRealpath(resolvedWorkspace);
  const storeKey = computeStoreKey(canonicalPath);
  const expectedStorePath = join(root, 'stores', `${storeKey}.db`);

  const indexed = findInProjectsIndex(root, canonicalPath, resolvedWorkspace);
  if (indexed) return { dbPath: indexed, expectedStorePath, storeKey };
  if (existsSync(expectedStorePath)) return { dbPath: expectedStorePath, expectedStorePath, storeKey };
  const legacyPath = join(canonicalPath, '.ag-memory-mcp', 'memory.db');
  if (existsSync(legacyPath)) return { dbPath: legacyPath, expectedStorePath, storeKey };
  return { dbPath: null, expectedStorePath, storeKey };
}

/** Returns the first existing `.ag-memory-mcp` SQLite DB path for `workspaceDir`, or `null`. */
export function resolveAgMemoryStorePath(workspaceDir: string, dataRoot?: string): string | null {
  return resolveAgMemoryStore(workspaceDir, dataRoot).dbPath;
}
