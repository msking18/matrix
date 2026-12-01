/**
 * @fileoverview Path B direct SQLite WAL reader for sub-millisecond `.ag-memory-mcp`
 * hydration, file-anchored invariant lookup, and dead-end queries (`docs/04`, ADR D5).
 */

import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type {
  AgDeadEndRecord,
  AgMemoryCategory,
  AgMemoryNode,
  AgSessionTimelineEntry,
  HydratedWorkspaceMemory,
} from './memory-types.ts';

type Row = Record<string, string | null>;

/** Initializes idempotent `.ag-memory-mcp` `memory_nodes` and `dead_ends` tables on `db`. */
export function initAgMemorySchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_nodes (
      id TEXT PRIMARY KEY, slug TEXT, category TEXT NOT NULL, title TEXT NOT NULL,
      summary TEXT NOT NULL, tags_json TEXT NOT NULL DEFAULT '[]',
      files_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ag_nodes_category ON memory_nodes(category, updated_at DESC);
    CREATE TABLE IF NOT EXISTS dead_ends (
      id TEXT PRIMARY KEY, error_pattern TEXT NOT NULL, attempted_solution TEXT NOT NULL,
      root_cause TEXT NOT NULL, files_json TEXT NOT NULL DEFAULT '[]',
      kind TEXT NOT NULL DEFAULT 'error_loop', constraints_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'ACTIVE', created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ag_dead_ends_status ON dead_ends(status, created_at DESC);
  `);
}

function parseJsonArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function normalizePath(filePath: string): string {
  return filePath.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function mapMemoryNode(row: Row): AgMemoryNode {
  return {
    id: row.id ?? '',
    ...(row.slug ? { slug: row.slug } : {}),
    category: (row.category ?? 'note') as AgMemoryCategory,
    title: row.title ?? '',
    summary: row.summary ?? '',
    tags: parseJsonArray(row.tags_json),
    files: parseJsonArray(row.files_json),
    updatedAt: row.updated_at ?? '',
  };
}

function mapDeadEnd(row: Row): AgDeadEndRecord {
  return {
    id: row.id ?? '',
    errorPattern: row.error_pattern ?? '',
    attemptedSolution: row.attempted_solution ?? '',
    rootCause: row.root_cause ?? '',
    files: parseJsonArray(row.files_json),
    kind: row.kind === 'architectural' ? 'architectural' : 'error_loop',
    constraints: parseJsonArray(row.constraints_json),
    status: row.status === 'REOPENED' ? 'REOPENED' : 'ACTIVE',
    createdAt: row.created_at ?? '',
  };
}

/** Direct read-only SQLite reader for `.ag-memory-mcp` project databases. */
export class AgMemorySqliteReader {
  private readonly db: DatabaseSync | null;
  private readonly ownsDb: boolean;

  /** Opens an existing `.ag-memory-mcp` DB read-only (`null` if missing) or wraps `DatabaseSync`. */
  constructor(dbOrPath: string | DatabaseSync) {
    if (typeof dbOrPath === 'string') {
      const isMem = dbOrPath === ':memory:' || dbOrPath.startsWith('file::memory:');
      if (!isMem && !dbOrPath.startsWith('file:') && !existsSync(dbOrPath)) {
        this.db = null;
        this.ownsDb = false;
        return;
      }
      this.db = isMem ? new DatabaseSync(dbOrPath) : new DatabaseSync(dbOrPath, { readOnly: true });
      this.ownsDb = true;
      this.db.exec('PRAGMA busy_timeout = 5000;');
      return;
    }
    this.db = dbOrPath;
    this.ownsDb = false;
  }

  private hasTable(name: string): boolean {
    if (!this.db) return false;
    const row = this.db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name) as { ok?: number } | undefined;
    return row?.ok === 1;
  }

  /** Reads zero-turn hydration state (`architecture` nodes, top 5 `session` logs, active dead-end count). */
  getHydratedStatus(projectPath: string): HydratedWorkspaceMemory {
    if (!this.db) {
      return { projectPath, initialized: false, architectureNodes: [], recentSessions: [], activeDeadEndsCount: 0 };
    }
    const hasNodes = this.hasTable('memory_nodes');
    const hasDeadEnds = this.hasTable('dead_ends');
    const archRows = hasNodes
      ? (this.db.prepare(
          "SELECT * FROM memory_nodes WHERE category = 'architecture' ORDER BY updated_at DESC, id ASC",
        ).all() as Row[])
      : [];
    const sessionRows = hasNodes
      ? (this.db.prepare(
          "SELECT * FROM memory_nodes WHERE category = 'session' ORDER BY updated_at DESC, id DESC LIMIT 5",
        ).all() as Row[])
      : [];
    const cntRow = hasDeadEnds
      ? (this.db.prepare("SELECT COUNT(*) AS cnt FROM dead_ends WHERE status = 'ACTIVE'").get() as
          | { cnt?: number }
          | undefined)
      : undefined;

    const architectureNodes = archRows.map(mapMemoryNode);
    const recentSessions: AgSessionTimelineEntry[] = sessionRows.map((r) => ({
      id: r.id ?? '',
      title: r.title ?? '',
      summary: r.summary ?? '',
      files: parseJsonArray(r.files_json),
      createdAt: r.created_at ?? r.updated_at ?? '',
    }));
    return {
      projectPath,
      initialized: architectureNodes.length > 0,
      architectureNodes,
      recentSessions,
      activeDeadEndsCount: Number(cntRow?.cnt ?? 0),
    };
  }

  /** Finds memory nodes and `ACTIVE` dead-ends overlapping any normalized workspace-relative file path. */
  getFileMemories(filePaths: string[]): { nodes: AgMemoryNode[]; deadEnds: AgDeadEndRecord[] } {
    if (!this.db) return { nodes: [], deadEnds: [] };
    const targets = new Set(filePaths.map(normalizePath).filter((p) => p.length > 0));
    if (targets.size === 0) return { nodes: [], deadEnds: [] };
    const overlaps = (raw: string | null): boolean =>
      parseJsonArray(raw).some((f) => targets.has(normalizePath(f)));

    const nodes = this.hasTable('memory_nodes')
      ? (this.db.prepare('SELECT * FROM memory_nodes ORDER BY updated_at DESC, id ASC').all() as Row[])
          .filter((r) => overlaps(r.files_json))
          .map(mapMemoryNode)
      : [];
    const deadEnds = this.hasTable('dead_ends')
      ? (this.db.prepare(
          "SELECT * FROM dead_ends WHERE status = 'ACTIVE' ORDER BY created_at DESC, id ASC",
        ).all() as Row[])
          .filter((r) => overlaps(r.files_json))
          .map(mapDeadEnd)
      : [];
    return { nodes, deadEnds };
  }

  /** Matches `ACTIVE` dead-ends against `error_pattern`, `attempted_solution`, or `root_cause`. */
  checkDeadEnds(query: string): AgDeadEndRecord[] {
    const q = query.trim();
    if (!this.db || !q || !this.hasTable('dead_ends')) return [];
    const pat = `%${q.toLowerCase().replace(/[\\%_]/g, '\\$&')}%`;
    const rows = this.db.prepare(
      `SELECT * FROM dead_ends WHERE status = 'ACTIVE'
       AND (LOWER(error_pattern) LIKE ? ESCAPE '\\' OR LOWER(attempted_solution) LIKE ? ESCAPE '\\'
            OR LOWER(root_cause) LIKE ? ESCAPE '\\')
       ORDER BY created_at DESC, id ASC`,
    ).all(pat, pat, pat) as Row[];
    return rows.map(mapDeadEnd);
  }

  /** Closes the owned SQLite connection (no-op if injected or missing). */
  close(): void {
    if (this.ownsDb && this.db) this.db.close();
  }
}
