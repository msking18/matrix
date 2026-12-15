/**
 * @fileoverview Deterministic `.ag-memory-mcp` project store bootstrapper that
 * initializes `memory_nodes`, `projects_index.json`, and baseline architecture nodes.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getAgMemoryDataRoot, resolveAgMemoryStore } from './ag-memory-paths.ts';
import { initAgMemorySchema } from './direct-sqlite-reader.ts';

export interface ProjectMemoryBootstrapOptions {
  dataRoot?: string;
  projectName?: string;
}

export interface ProjectMemoryBootstrapResult {
  dbPath: string;
  created: boolean;
  seededCount: number;
  alreadyInitialized: boolean;
}

interface SeedNode {
  id: string;
  slug: string;
  title: string;
  summary: string;
  tags: string[];
  files: string[];
}

const SKIP_DIRS = new Set(['.git', 'node_modules', '.matrix', 'dist', 'build', '.next', 'target', '__pycache__']);
const MANIFEST_FILES = ['package.json', 'tsconfig.json', 'pyproject.toml', 'requirements.txt', 'Cargo.toml', 'go.mod', 'Dockerfile'];
const ENTRY_CANDIDATES = ['src/index.ts', 'src/main.ts', 'index.ts', 'index.js', 'main.py', 'app.py', 'src/main.rs', 'src/lib.rs', 'main.go'];

function safeRealpath(target: string): string {
  const abs = resolve(target);
  try { return (realpathSync.native ?? realpathSync)(abs); } catch { return abs; }
}

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try { return JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>; } catch { return null; }
}

function hasArchitectureRow(db: DatabaseSync): boolean {
  for (const table of ['memories', 'memory_nodes']) {
    const tbl = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { ok?: number } | undefined;
    if (tbl?.ok !== 1) continue;
    const row = db.prepare(`SELECT 1 AS ok FROM ${table} WHERE category = 'architecture' LIMIT 1`).get() as { ok?: number } | undefined;
    if (row?.ok === 1) return true;
  }
  return false;
}

function registerProjectIndex(dataRoot: string, storeKey: string, canonicalPath: string, dbFile: string, updatedAt: string): void {
  const storesDir = join(dataRoot, 'stores');
  mkdirSync(storesDir, { recursive: true });
  const indexPath = join(storesDir, 'projects_index.json');
  const existing = readJsonSafe(indexPath) ?? {};
  const prevProjects = typeof existing.projects === 'object' && existing.projects !== null
    ? (existing.projects as Record<string, unknown>) : {};
  const prev = prevProjects[storeKey] && typeof prevProjects[storeKey] === 'object' ? (prevProjects[storeKey] as Record<string, unknown>) : {};
  const next = { ...existing, projects: { ...prevProjects, [storeKey]: { ...prev, storeKey, canonicalPath, dbFile, aliases: Array.isArray(prev.aliases) ? prev.aliases : [], firstSeenAt: prev.firstSeenAt ?? updatedAt, lastAccessedAt: updatedAt, updatedAt } } };
  const tmpPath = join(storesDir, `projects_index.${process.pid}.${Date.now()}.tmp`);
  writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, indexPath);
}

function scanWorkspace(workspaceDir: string, projectName?: string): SeedNode[] {
  const absRoot = resolve(workspaceDir);
  const pkg = readJsonSafe(join(absRoot, 'package.json'));
  const manifests = MANIFEST_FILES.filter((f) => existsSync(join(absRoot, f)));
  const treeLines: string[] = [];
  const entries = existsSync(absRoot) ? readdirSync(absRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)) : [];
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    treeLines.push(entry.isDirectory() ? `- ${entry.name}/` : `- ${entry.name}`);
    if (entry.isDirectory() && treeLines.length < 40) {
      const children = readdirSync(join(absRoot, entry.name), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const child of children.slice(0, 12)) {
        if (!SKIP_DIRS.has(child.name)) treeLines.push(child.isDirectory() ? `  - ${child.name}/` : `  - ${child.name}`);
      }
    }
    if (treeLines.length >= 40) break;
  }
  const detectedEntries = ENTRY_CANDIDATES.filter((p) => existsSync(join(absRoot, p)));
  if (typeof pkg?.main === 'string' && !detectedEntries.includes(pkg.main)) detectedEntries.push(pkg.main);

  const stackLines: string[] = [`# Tech Stack (${projectName ?? (typeof pkg?.name === 'string' ? pkg.name : basename(absRoot))})`];
  if (manifests.length === 0) {
    stackLines.push('Empty / Scratch Workspace (no package or language manifests detected).');
  } else {
    stackLines.push(`Detected manifests: ${manifests.map((m) => `\`${m}\``).join(', ')}`);
    if (pkg) {
      const deps = Object.keys((pkg.dependencies as Record<string, unknown> | undefined) ?? {});
      const devDeps = Object.keys((pkg.devDependencies as Record<string, unknown> | undefined) ?? {});
      if (typeof pkg.type === 'string') stackLines.push(`- Module type: \`${pkg.type}\``);
      if (Array.isArray(pkg.workspaces)) stackLines.push(`- Workspaces: ${pkg.workspaces.join(', ')}`);
      if (deps.length > 0) stackLines.push(`- Dependencies (${deps.length}): ${deps.slice(0, 12).join(', ')}`);
      if (devDeps.length > 0) stackLines.push(`- DevDependencies (${devDeps.length}): ${devDeps.slice(0, 12).join(', ')}`);
    }
  }

  const structLines = ['# Project Structure', ...(treeLines.length > 0 ? treeLines : ['- (empty directory)'])];
  if (detectedEntries.length > 0) structLines.push('', `Entry points: ${detectedEntries.map((e) => `\`${e}\``).join(', ')}`);

  const scriptEntries = Object.entries((pkg?.scripts as Record<string, unknown> | undefined) ?? {});
  const runLines: string[] = ['# Build & Run Commands'];
  for (const [k, v] of scriptEntries.slice(0, 15)) runLines.push(`- \`npm run ${k}\`: \`${String(v)}\``);
  if (manifests.includes('Cargo.toml')) runLines.push('- `cargo build` / `cargo test`');
  if (manifests.includes('go.mod')) runLines.push('- `go build ./...` / `go test ./...`');
  if (manifests.includes('pyproject.toml') || manifests.includes('requirements.txt')) runLines.push('- `pytest`');
  if (runLines.length === 1) runLines.push('- No build or test commands detected yet.');

  const isEmpty = manifests.length === 0 && treeLines.length === 0;
  const emptyTag = isEmpty ? ['bootstrap-empty'] : [];
  return [
    { id: 'arch-tech-stack', slug: 'tech-stack', title: 'Tech Stack', summary: stackLines.join('\n'), tags: ['bootstrap', 'tech-stack', ...emptyTag], files: manifests },
    { id: 'arch-project-structure', slug: 'project-structure', title: 'Project Structure', summary: structLines.join('\n'), tags: ['bootstrap', 'structure', ...emptyTag], files: detectedEntries },
    { id: 'arch-build-run', slug: 'build-run', title: 'Build & Run', summary: runLines.join('\n'), tags: ['bootstrap', 'scripts', ...emptyTag], files: pkg ? ['package.json'] : manifests },
  ];
}

function hasEmptyBootstrapStub(db: DatabaseSync): boolean {
  try {
    const row = db
      .prepare(
        `SELECT 1 AS ok FROM memory_nodes
         WHERE id = 'arch-tech-stack'
           AND (tags_json LIKE '%"bootstrap-empty"%' OR summary LIKE '%Empty / Scratch Workspace%')
         LIMIT 1`,
      )
      .get() as { ok?: number } | undefined;
    return row?.ok === 1;
  } catch {
    return false;
  }
}

function upsertSeedNodes(db: DatabaseSync, nodes: SeedNode[], now: string): number {
  const upd = db.prepare(`
    UPDATE memory_nodes
    SET title = ?, summary = ?, tags_json = ?, files_json = ?, updated_at = ?
    WHERE id = ?
  `);
  const ins = db.prepare(`
    INSERT OR IGNORE INTO memory_nodes (id, slug, category, title, summary, tags_json, files_json, created_at, updated_at)
    VALUES (?, ?, 'architecture', ?, ?, ?, ?, ?, ?)
  `);
  let touched = 0;
  for (const n of nodes) {
    const u = upd.run(n.title, n.summary, JSON.stringify(n.tags), JSON.stringify(n.files), now, n.id);
    if (Number(u.changes) > 0) touched += Number(u.changes);
    else touched += Number(ins.run(n.id, n.slug, n.title, n.summary, JSON.stringify(n.tags), JSON.stringify(n.files), now, now).changes);
  }
  const hasMemories = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'memories'").get() as { ok?: number } | undefined;
  if (hasMemories?.ok === 1) {
    const cols = new Set((db.prepare('PRAGMA table_info(memories)').all() as Array<{ name?: string }>).map((c) => c.name ?? ''));
    const useStatus = cols.has('status');
    const memUpd = db.prepare(`UPDATE memories SET title = ?, summary = ?, tags_json = ?, files_json = ?, updated_at = ? WHERE id = ?`);
    const memIns = db.prepare(
      useStatus
        ? `INSERT OR IGNORE INTO memories (id, slug, category, title, summary, tags_json, files_json, status, created_at, updated_at) VALUES (?, ?, 'architecture', ?, ?, ?, ?, 'active', ?, ?)`
        : `INSERT OR IGNORE INTO memories (id, slug, category, title, summary, tags_json, files_json, created_at, updated_at) VALUES (?, ?, 'architecture', ?, ?, ?, ?, ?, ?)`,
    );
    for (const n of nodes) {
      const u = memUpd.run(n.title, n.summary, JSON.stringify(n.tags), JSON.stringify(n.files), now, n.id);
      if (Number(u.changes) === 0) memIns.run(n.id, n.slug, n.title, n.summary, JSON.stringify(n.tags), JSON.stringify(n.files), now, now);
    }
  }
  return touched;
}

function insertSeedNodes(db: DatabaseSync, nodes: SeedNode[], now: string): number {
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO memory_nodes (id, slug, category, title, summary, tags_json, files_json, created_at, updated_at)
    VALUES (?, ?, 'architecture', ?, ?, ?, ?, ?, ?)
  `);
  let inserted = 0;
  for (const n of nodes) {
    const r = stmt.run(n.id, n.slug, n.title, n.summary, JSON.stringify(n.tags), JSON.stringify(n.files), now, now);
    inserted += Number(r.changes);
  }
  const hasMemories = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'memories'").get() as { ok?: number } | undefined;
  if (hasMemories?.ok === 1) {
    const cols = new Set((db.prepare('PRAGMA table_info(memories)').all() as Array<{ name?: string }>).map((c) => c.name ?? ''));
    const useStatus = cols.has('status');
    const memStmt = db.prepare(
      useStatus
        ? `INSERT OR IGNORE INTO memories (id, slug, category, title, summary, tags_json, files_json, status, created_at, updated_at) VALUES (?, ?, 'architecture', ?, ?, ?, ?, 'active', ?, ?)`
        : `INSERT OR IGNORE INTO memories (id, slug, category, title, summary, tags_json, files_json, created_at, updated_at) VALUES (?, ?, 'architecture', ?, ?, ?, ?, ?, ?)`,
    );
    for (const n of nodes) {
      memStmt.run(n.id, n.slug, n.title, n.summary, JSON.stringify(n.tags), JSON.stringify(n.files), now, now);
    }
  }
  return inserted;
}

/** Ensures a workspace has an initialized `.ag-memory-mcp` SQLite store with baseline `architecture` nodes. */
export function ensureProjectMemoryInitialized(
  workspaceDir: string,
  options?: ProjectMemoryBootstrapOptions,
): ProjectMemoryBootstrapResult {
  const res = resolveAgMemoryStore(workspaceDir, options?.dataRoot);
  if (res.dbPath && existsSync(res.dbPath)) {
    let needsStubRefresh = false;
    const existingDb = new DatabaseSync(res.dbPath, { readOnly: true });
    try {
      existingDb.exec('PRAGMA busy_timeout = 5000;');
      if (hasArchitectureRow(existingDb)) {
        needsStubRefresh = hasEmptyBootstrapStub(existingDb);
        if (!needsStubRefresh) {
          return { dbPath: res.dbPath, created: false, seededCount: 0, alreadyInitialized: true };
        }
      }
    } finally {
      existingDb.close();
    }
    if (needsStubRefresh) {
      const refreshedNodes = scanWorkspace(workspaceDir, options?.projectName);
      if (refreshedNodes[0]?.tags.includes('bootstrap-empty')) {
        return { dbPath: res.dbPath, created: false, seededCount: 0, alreadyInitialized: true };
      }
      const now = new Date().toISOString();
      const rwDb = new DatabaseSync(res.dbPath);
      let seededCount = 0;
      try {
        rwDb.exec('PRAGMA busy_timeout = 5000;');
        initAgMemorySchema(rwDb);
        seededCount = upsertSeedNodes(rwDb, refreshedNodes, now);
      } finally {
        rwDb.close();
      }
      return { dbPath: res.dbPath, created: false, seededCount, alreadyInitialized: false };
    }
  }

  let targetPath = res.dbPath ?? res.expectedStorePath;
  try {
    mkdirSync(dirname(targetPath), { recursive: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'EPERM' && code !== 'EACCES') throw err;
    targetPath = join(resolve(workspaceDir), '.ag-memory-mcp', 'memory.db');
    mkdirSync(dirname(targetPath), { recursive: true });
  }
  const created = !existsSync(targetPath);
  const now = new Date().toISOString();
  const db = new DatabaseSync(targetPath);
  let seededCount = 0;
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    initAgMemorySchema(db);
    const nodes = scanWorkspace(workspaceDir, options?.projectName);
    seededCount = insertSeedNodes(db, nodes, now);
  } finally {
    db.close();
  }
  try {
    registerProjectIndex(getAgMemoryDataRoot(options?.dataRoot), res.storeKey, safeRealpath(workspaceDir), basename(targetPath), now);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'EPERM' && code !== 'EACCES') throw err;
  }
  return { dbPath: targetPath, created, seededCount, alreadyInitialized: false };
}
