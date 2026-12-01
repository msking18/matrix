/**
 * @fileoverview Dual-scope SQLite reader for `.ag-memory-mcp` v3.2.0 project stores
 * (`memories`, `dead_ends`, legacy `memory_nodes`) and machine-wide `global.db` (`global_memories`).
 */

import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { resolveAgMemoryStorePath, resolveGlobalMemoryDbPath } from './ag-memory-paths.ts';
import type { AgDeadEndRecord, AgMemoryCategory, AgMemoryNode } from './memory-types.ts';

type SqlRow = Record<string, string | number | bigint | null | undefined>;

/** Normalized machine-wide knowledge graph node read from `.ag-memory-mcp/global.db`. */
export interface GlobalMemoryNode {
  id: string;
  scope: 'global';
  category: AgMemoryCategory;
  title: string;
  summary: string;
  tags: string[];
  techStack: string;
  sourceProject: string | null;
  files: string[];
  updatedAt: string;
  createdAt: string;
}

/** Query options for {@link listAllProjectMemories}. */
export interface ProjectMemorySearchOptions {
  dataRoot?: string;
  category?: string;
  query?: string;
  limit?: number;
}

export type GlobalMemorySearchOptions = ProjectMemorySearchOptions & { globalDbPath?: string };
export type DualScopeSearchOptions = GlobalMemorySearchOptions & { scope?: 'all' | 'project' | 'global' };
export type ProjectMemoryListResult = {
  initialized: boolean; dbPath: string | null; nodes: AgMemoryNode[]; deadEnds: AgDeadEndRecord[];
};
export type GlobalMemoryReadResult = { available: boolean; dbPath: string; nodes: GlobalMemoryNode[] };
export type DualScopeMemoryResult = {
  projectInitialized: boolean; projectDbPath: string | null; globalAvailable: boolean;
  globalDbPath: string; projectNodes: AgMemoryNode[]; globalNodes: GlobalMemoryNode[]; deadEnds: AgDeadEndRecord[];
};

function openReadOnly(dbPath: string): DatabaseSync | null {
  if (!existsSync(dbPath)) return null;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 5000;');
  return db;
}

function getCols(db: DatabaseSync, table: 'memories' | 'memory_nodes' | 'dead_ends' | 'global_memories'): Set<string> {
  const ok = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { ok?: number } | undefined;
  if (ok?.ok !== 1) return new Set();
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
  return new Set(cols.map((c) => String(c.name ?? '')).filter(Boolean));
}

function parseJsonArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch { return []; }
}

const asCat = (raw: unknown, fb: AgMemoryCategory): AgMemoryCategory =>
  (typeof raw === 'string' && raw.trim() ? raw.trim() : fb) as AgMemoryCategory;
const normCat = (cat?: string): string | null => { const t = cat?.trim().toLowerCase(); return !t || t === 'all' ? null : t; };
const str = (v: unknown): string => (v == null ? '' : String(v));

function filterAndLimit<T>(
  items: T[], query: string | undefined, limit: number | undefined,
  toFields: (item: T) => Array<string | null | undefined | string[]>, predicate?: (item: T) => boolean,
): T[] {
  const tokens = (query?.trim().toLowerCase() ?? '').split(/\s+/).filter(Boolean);
  const filtered = items.filter((item) => {
    if (predicate && !predicate(item)) return false;
    if (tokens.length === 0) return true;
    const hay = toFields(item).flatMap((f) => (Array.isArray(f) ? f : [f ?? ''])).join('\n').toLowerCase();
    return tokens.every((t) => hay.includes(t));
  });
  return typeof limit === 'number' && Number.isFinite(limit) && limit >= 0 ? filtered.slice(0, Math.floor(limit)) : filtered;
}

function mapNode(r: SqlRow): AgMemoryNode {
  return {
    id: str(r.id), ...(r.slug ? { slug: str(r.slug) } : {}), category: asCat(r.category, 'note'),
    title: str(r.title), summary: str(r.summary), tags: parseJsonArray(r.tags_json),
    files: parseJsonArray(r.files_json), updatedAt: str(r.updated_at ?? r.created_at),
  };
}

function mapDeadEnd(r: SqlRow, cols: Set<string>): AgDeadEndRecord {
  return {
    id: str(r.id), errorPattern: str(r.error_pattern), attemptedSolution: str(r.attempted_solution),
    rootCause: str(r.root_cause), files: parseJsonArray(r.files_json),
    kind: cols.has('kind') && r.kind === 'architectural' ? 'architectural' : 'error_loop',
    constraints: cols.has('constraints_json') ? parseJsonArray(r.constraints_json) : [],
    status: cols.has('status') && r.status === 'REOPENED' ? 'REOPENED' : 'ACTIVE', createdAt: str(r.created_at),
  };
}

function mapGlobalNode(r: SqlRow): GlobalMemoryNode {
  const src = str(r.source_project).trim();
  return {
    id: str(r.id), scope: 'global', category: asCat(r.category, 'pattern'), title: str(r.title),
    summary: str(r.summary), tags: parseJsonArray(r.tags_json), techStack: str(r.tech_stack),
    sourceProject: src || null, files: parseJsonArray(r.files_json),
    updatedAt: str(r.updated_at ?? r.created_at), createdAt: str(r.created_at ?? r.updated_at),
  };
}

/** Reads all active project memories and dead-ends from v3.2.0 or legacy `.ag-memory-mcp` stores. */
export function listAllProjectMemories(
  workspaceDir: string,
  options?: ProjectMemorySearchOptions,
): ProjectMemoryListResult {
  const dbPath = resolveAgMemoryStorePath(workspaceDir, options?.dataRoot);
  const db = dbPath ? openReadOnly(dbPath) : null;
  if (!db || !dbPath) return { initialized: false, dbPath: null, nodes: [], deadEnds: [] };
  try {
    const memCols = getCols(db, 'memories');
    const legacyCols = memCols.size === 0 ? getCols(db, 'memory_nodes') : new Set<string>();
    const sql = memCols.size > 0
      ? `${memCols.has('status') ? "SELECT * FROM memories WHERE LOWER(status) = 'active'" : 'SELECT * FROM memories'} ORDER BY COALESCE(updated_at, created_at) DESC, id ASC`
      : legacyCols.size > 0 ? 'SELECT * FROM memory_nodes ORDER BY COALESCE(updated_at, created_at) DESC, id ASC' : null;
    const allNodes = (sql ? (db.prepare(sql).all() as SqlRow[]) : []).map(mapNode);
    const deadCols = getCols(db, 'dead_ends');
    const allDeadEnds = (deadCols.size > 0
      ? (db.prepare('SELECT * FROM dead_ends ORDER BY created_at DESC, id ASC').all() as SqlRow[])
      : []).map((r) => mapDeadEnd(r, deadCols));
    const cat = normCat(options?.category);
    const nodes = filterAndLimit(
      allNodes, options?.query, options?.limit,
      (n) => [n.title, n.summary, n.tags, n.files, n.slug],
      (n) => !cat || n.category.toLowerCase() === cat,
    );
    const deadEnds = cat && cat !== 'dead_end' ? [] : filterAndLimit(
      allDeadEnds, options?.query, options?.limit,
      (d) => [d.errorPattern, d.attemptedSolution, d.rootCause, d.files, d.constraints],
    );
    return { initialized: allNodes.length > 0 || allDeadEnds.length > 0, dbPath, nodes, deadEnds };
  } finally {
    db.close();
  }
}

/** Reads and filters global knowledge graph records from `.ag-memory-mcp/global.db`. */
export function readGlobalMemoryDb(options?: GlobalMemorySearchOptions): GlobalMemoryReadResult {
  const dbPath = resolveGlobalMemoryDbPath(options);
  const db = openReadOnly(dbPath);
  if (!db) return { available: false, dbPath, nodes: [] };
  try {
    if (getCols(db, 'global_memories').size === 0) return { available: false, dbPath, nodes: [] };
    const rows = db.prepare('SELECT * FROM global_memories ORDER BY COALESCE(updated_at, created_at) DESC, id ASC').all() as SqlRow[];
    const cat = normCat(options?.category);
    const nodes = filterAndLimit(
      rows.map(mapGlobalNode), options?.query, options?.limit,
      (n) => [n.title, n.summary, n.tags, n.techStack, n.sourceProject, n.files],
      (n) => !cat || n.category.toLowerCase() === cat,
    );
    return { available: true, dbPath, nodes };
  } finally {
    db.close();
  }
}

/** Searches across project store and global knowledge graph according to `options.scope`. */
export function searchDualScopeMemory(workspaceDir: string, options?: DualScopeSearchOptions): DualScopeMemoryResult {
  const scope = options?.scope ?? 'all';
  const globalDbPath = resolveGlobalMemoryDbPath(options);
  const project = scope === 'global' ? { initialized: false, dbPath: null, nodes: [], deadEnds: [] } : listAllProjectMemories(workspaceDir, options);
  const global = scope === 'project' ? { available: false, dbPath: globalDbPath, nodes: [] } : readGlobalMemoryDb(options);
  return {
    projectInitialized: project.initialized, projectDbPath: project.dbPath,
    globalAvailable: global.available, globalDbPath: global.dbPath,
    projectNodes: project.nodes, globalNodes: global.nodes, deadEnds: project.deadEnds,
  };
}
