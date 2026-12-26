/**
 * @fileoverview Background task control tools and direct `.ag-memory-mcp` SQLite
 * read/write helpers (`save_project_memory`, `get_file_memories`, `check_dead_ends`, `record_dead_end`).
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { listAllProjectMemories, resolveAgMemoryStorePath } from '../../../../../../packages/memory-bridge/src/index.ts';
import type { DlpSecretFirewall } from '../../../../../../packages/security-vault/src/index.ts';
import type { BackgroundTaskManager } from '../runtime/background-task-manager.ts';
import { MEMORY_WRITE_CATEGORIES } from './agent-tools-schemas.helper.ts';
import { ensureShellCheckpoint } from './tool-snapshot.helper.ts';
export { capMcpOutput, runCallMcpTool, runInspectMcpTool, runReadMcpResource } from './agent-tools-mcp.helper.ts';

type ExtendedBgManager = BackgroundTaskManager & {
  startBackgroundCommand?: (opts: {
    command: string; cwd: string; nodeId?: string; bypassSandbox?: boolean; dlpFirewall?: DlpSecretFirewall;
    sandboxMode?: 'TIER1_KERNEL' | 'TIER2_CONTAINER'; containerImage?: string;
  }) => unknown | Promise<unknown>;
  getTaskOutput?: (taskId: string, tailChars?: number) => unknown;
};

export interface ExtraToolParams {
  toolName: string; wsDir: string; memoryWsDir?: string; nodeId?: string; checkpointId?: string; checkpointedShell?: Set<string>;
  approvedElevation?: boolean; dlpFirewall?: DlpSecretFirewall; dataRoot?: string;
  backgroundTaskManager?: BackgroundTaskManager; sandboxMode?: 'TIER1_KERNEL' | 'TIER2_CONTAINER'; sandboxContainerImage?: string; args: Record<string, unknown>;
}

const WRITE_CAT_SET = new Set<string>(MEMORY_WRITE_CATEGORIES);
const normPath = (p: string): string => p.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
const cleanArr = (raw: unknown, max: number, normalizePaths = false): string[] =>
  Array.isArray(raw)
    ? raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((s) => (normalizePaths ? normPath(s) : s.trim())).slice(0, max)
    : [];

function getCols(db: DatabaseSync, table: string): Set<string> {
  const exists = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { ok?: number } | undefined;
  if (exists?.ok !== 1) return new Set();
  return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>).map((c) => String(c.name ?? '')).filter(Boolean));
}

function upsertMemoryTable(
  db: DatabaseSync, table: 'memories' | 'memory_nodes', cols: Set<string>,
  rec: { id: string; slug: string | null; category: string; title: string; summary: string; tags: string[]; files: string[]; now: string },
): { id: string; action: 'created' | 'updated' } {
  let existingId: string | null = null;
  if (rec.slug && cols.has('slug')) {
    const row = db.prepare(`SELECT id FROM ${table} WHERE slug = ? LIMIT 1`).get(rec.slug) as { id?: string } | undefined;
    if (row?.id) existingId = String(row.id);
  }
  const tagsJson = JSON.stringify(rec.tags), filesJson = JSON.stringify(rec.files);
  if (existingId) {
    const setStatus = cols.has('status') ? ", status = 'active'" : '';
    db.prepare(`UPDATE ${table} SET category = ?, title = ?, summary = ?, tags_json = ?, files_json = ?, updated_at = ?${setStatus} WHERE id = ?`)
      .run(rec.category, rec.title, rec.summary, tagsJson, filesJson, rec.now, existingId);
    return { id: existingId, action: 'updated' };
  }
  const fields = ['id', ...(cols.has('slug') ? ['slug'] : []), 'category', 'title', 'summary', 'tags_json', 'files_json', ...(cols.has('status') ? ['status'] : []), 'created_at', 'updated_at'];
  const vals = [rec.id, ...(cols.has('slug') ? [rec.slug] : []), rec.category, rec.title, rec.summary, tagsJson, filesJson, ...(cols.has('status') ? ['active'] : []), rec.now, rec.now];
  db.prepare(`INSERT INTO ${table} (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`).run(...vals);
  return { id: rec.id, action: 'created' };
}

function runSaveProjectMemory(wsDir: string, dataRoot: string | undefined, args: Record<string, unknown>): string {
  const title = String(args.title ?? '').trim(), summary = String(args.summary ?? '').trim();
  if (!title || !summary) throw new Error('save_project_memory requires non-empty title and summary.');
  const dbPath = resolveAgMemoryStorePath(wsDir, dataRoot);
  if (!dbPath || !existsSync(dbPath)) return JSON.stringify({ ok: false, error: 'Project memory store is not initialized for this workspace.' });
  const rawCat = typeof args.category === 'string' ? args.category.trim().toLowerCase() : 'note';
  const category = WRITE_CAT_SET.has(rawCat) ? rawCat : 'note';
  const rawSlug = typeof args.slug === 'string' ? args.slug.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) : '';
  const slug = rawSlug || null;
  const tags = cleanArr(args.tags, 20), files = cleanArr(args.files, 50, true);
  const now = new Date().toISOString();
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const memCols = getCols(db, 'memories'), nodeCols = getCols(db, 'memory_nodes');
    if (memCols.size === 0 && nodeCols.size === 0) return JSON.stringify({ ok: false, error: 'Project memory schema is not initialized.' });
    let id = slug ? `mem-${slug}` : `mem-${randomUUID().slice(0, 12)}`;
    let action: 'created' | 'updated' = 'created';
    if (memCols.size > 0) {
      const r = upsertMemoryTable(db, 'memories', memCols, { id, slug, category, title, summary, tags, files, now });
      id = r.id; action = r.action;
      try {
        if (getCols(db, 'memories_fts').size > 0) {
          db.prepare('DELETE FROM memories_fts WHERE id = ?').run(id);
          db.prepare('INSERT INTO memories_fts (id, title, tags_text, files_text, summary) VALUES (?, ?, ?, ?, ?)')
            .run(id, title, tags.join(' '), files.join(' '), summary);
        }
      } catch { /* best-effort FTS sync */ }
    }
    if (nodeCols.size > 0) {
      const r = upsertMemoryTable(db, 'memory_nodes', nodeCols, { id, slug, category, title, summary, tags, files, now });
      if (memCols.size === 0) { id = r.id; action = r.action; }
    }
    return JSON.stringify({ ok: true, id, action, category, ...(slug ? { slug } : {}), files });
  } finally { db.close(); }
}

function runGetFileMemories(wsDir: string, dataRoot: string | undefined, args: Record<string, unknown>): string {
  const filePaths = cleanArr(args.filePaths, 50, true);
  if (filePaths.length === 0) throw new Error('get_file_memories requires a non-empty filePaths array.');
  const res = listAllProjectMemories(wsDir, { dataRoot });
  if (!res.dbPath) return JSON.stringify({ ok: false, error: 'Project memory store is not initialized for this workspace.' });
  const targets = new Set(filePaths);
  const overlaps = (files: string[]): boolean => files.some((f) => targets.has(normPath(f)));
  const nodes = res.nodes.filter((n) => overlaps(n.files)).slice(0, 15).map((n) => ({
    id: n.id, ...(n.slug ? { slug: n.slug } : {}), category: n.category, title: n.title,
    summary: n.summary.length > 600 ? `${n.summary.slice(0, 600)}…` : n.summary, files: n.files, updatedAt: n.updatedAt,
  }));
  const deadEnds = res.deadEnds.filter((d) => d.status !== 'REOPENED' && overlaps(d.files)).slice(0, 10);
  return JSON.stringify({ ok: true, filePaths, nodes, deadEnds });
}

function runCheckDeadEnds(wsDir: string, dataRoot: string | undefined, args: Record<string, unknown>): string {
  const res = listAllProjectMemories(wsDir, { dataRoot });
  if (!res.dbPath) return JSON.stringify({ ok: false, error: 'Project memory store is not initialized for this workspace.' });
  const targetFile = typeof args.filePath === 'string' && args.filePath.trim() ? normPath(args.filePath) : '';
  const tokens = (typeof args.query === 'string' ? args.query.trim().toLowerCase() : '').split(/\s+/).filter(Boolean);
  const matched = res.deadEnds.filter((d) => {
    if (d.status === 'REOPENED') return false;
    if (targetFile && !d.files.some((f) => normPath(f) === targetFile)) return false;
    if (tokens.length === 0) return true;
    const hay = [d.errorPattern, d.attemptedSolution, d.rootCause, ...d.files, ...d.constraints].join('\n').toLowerCase();
    return tokens.every((t) => hay.includes(t));
  });
  return JSON.stringify({ ok: true, count: matched.length, deadEnds: matched.slice(0, 15) });
}

function runRecordDeadEnd(wsDir: string, dataRoot: string | undefined, args: Record<string, unknown>): string {
  const errorPattern = String(args.errorPattern ?? '').trim();
  const attemptedSolution = String(args.attemptedSolution ?? '').trim();
  const rootCause = String(args.rootCause ?? '').trim();
  if (!errorPattern || !attemptedSolution || !rootCause) throw new Error('record_dead_end requires errorPattern, attemptedSolution, and rootCause.');
  const dbPath = resolveAgMemoryStorePath(wsDir, dataRoot);
  if (!dbPath || !existsSync(dbPath)) return JSON.stringify({ ok: false, error: 'Project memory store is not initialized for this workspace.' });
  const kind = args.kind === 'architectural' ? 'architectural' : 'error_loop';
  const files = cleanArr(args.files, 30, true), id = `de-${randomUUID().slice(0, 12)}`, now = new Date().toISOString();
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    let cols = getCols(db, 'dead_ends');
    if (cols.size === 0) {
      db.exec(`CREATE TABLE IF NOT EXISTS dead_ends (id TEXT PRIMARY KEY, error_pattern TEXT NOT NULL, attempted_solution TEXT NOT NULL, root_cause TEXT NOT NULL, files_json TEXT NOT NULL DEFAULT '[]', kind TEXT NOT NULL DEFAULT 'error_loop', constraints_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'ACTIVE', created_at TEXT NOT NULL)`);
      cols = getCols(db, 'dead_ends');
    }
    const fields = ['id', 'error_pattern', 'attempted_solution', 'root_cause', 'files_json', ...(cols.has('kind') ? ['kind'] : []), ...(cols.has('constraints_json') ? ['constraints_json'] : []), ...(cols.has('status') ? ['status'] : []), 'created_at'];
    const vals = [id, errorPattern, attemptedSolution, rootCause, JSON.stringify(files), ...(cols.has('kind') ? [kind] : []), ...(cols.has('constraints_json') ? ['[]'] : []), ...(cols.has('status') ? ['ACTIVE'] : []), now];
    db.prepare(`INSERT INTO dead_ends (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`).run(...vals);
    return JSON.stringify({ ok: true, id, kind, files });
  } finally { db.close(); }
}

/** Dispatches background-task and project-memory tools (`start/check/kill_background_task`, memory/dead-end ops). */
export async function executeExtraProjectTool(p: ExtraToolParams): Promise<{ output: string } | null> {
  const mgr = p.backgroundTaskManager as ExtendedBgManager | undefined;
  if (p.toolName === 'start_background_command') {
    const command = String(p.args.command ?? '').trim();
    if (!command) throw new Error('start_background_command requires a non-empty command.');
    if (!mgr || typeof mgr.startBackgroundCommand !== 'function') throw new Error('start_background_command unavailable: backgroundTaskManager not configured.');
    if (p.checkpointId) ensureShellCheckpoint(p.wsDir, p.checkpointId, p.checkpointedShell);
    const res = await mgr.startBackgroundCommand({ command, cwd: p.wsDir, nodeId: p.nodeId, bypassSandbox: p.approvedElevation, dlpFirewall: p.dlpFirewall, ...(p.sandboxMode ? { sandboxMode: p.sandboxMode } : {}), ...(p.sandboxContainerImage ? { containerImage: p.sandboxContainerImage } : {}) });
    return { output: JSON.stringify(res) };
  }
  if (p.toolName === 'check_background_task') {
    if (!mgr) throw new Error('check_background_task unavailable: backgroundTaskManager not configured.');
    const taskId = typeof p.args.taskId === 'string' ? p.args.taskId.trim() : '';
    if (!taskId) {
      const tasks = mgr.list().slice(0, 20).map((t) => ({ id: t.id, kind: t.kind, title: t.title, status: t.status, exitCode: t.exitCode ?? null, pid: t.pid ?? null, startedAt: t.startedAt, ...(t.endedAt ? { endedAt: t.endedAt } : {}) }));
      return { output: JSON.stringify({ ok: true, count: tasks.length, tasks }) };
    }
    const tailChars = typeof p.args.tailChars === 'number' && Number.isFinite(p.args.tailChars) ? Math.min(32_000, Math.max(100, Math.floor(p.args.tailChars))) : 4000;
    const out = typeof mgr.getTaskOutput === 'function' ? mgr.getTaskOutput(taskId, tailChars) : mgr.get(taskId);
    if (!out) return { output: JSON.stringify({ ok: false, error: `Background task "${taskId}" not found.` }) };
    return { output: JSON.stringify(out) };
  }
  if (p.toolName === 'kill_background_task') {
    if (!mgr) throw new Error('kill_background_task unavailable: backgroundTaskManager not configured.');
    const taskId = String(p.args.taskId ?? '').trim();
    if (!taskId) throw new Error('kill_background_task requires taskId.');
    const killed = mgr.kill(taskId);
    return { output: JSON.stringify({ ok: killed, taskId, ...(killed ? {} : { error: 'Task not found or not running.' }) }) };
  }
  const memDir = p.memoryWsDir || p.wsDir;
  if (p.toolName === 'save_project_memory') return { output: runSaveProjectMemory(memDir, p.dataRoot, p.args) };
  if (p.toolName === 'get_file_memories') return { output: runGetFileMemories(memDir, p.dataRoot, p.args) };
  if (p.toolName === 'check_dead_ends') return { output: runCheckDeadEnds(memDir, p.dataRoot, p.args) };
  if (p.toolName === 'record_dead_end') return { output: runRecordDeadEnd(memDir, p.dataRoot, p.args) };
  return null;
}
