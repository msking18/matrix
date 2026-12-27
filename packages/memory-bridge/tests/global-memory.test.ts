/**
 * @fileoverview Integration tests for `@matrix/memory-bridge` `.ag-memory-mcp` v3.2.0
 * dual-scope SQLite reading, `projects_index.json` & legacy fallbacks, and filtering.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  getAgMemoryDataRoot, initAgMemorySchema, listAllProjectMemories, readGlobalMemoryDb,
  resolveAgMemoryStore, resolveAgMemoryStorePath, searchDualScopeMemory,
} from '../src/index.ts';

function createV3StoreDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE memories (id TEXT PRIMARY KEY, slug TEXT, title TEXT NOT NULL, summary TEXT NOT NULL, category TEXT NOT NULL, tags_json TEXT NOT NULL DEFAULT '[]', files_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'active', superseded_by TEXT, legacy_meta_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE dead_ends (id TEXT PRIMARY KEY, error_pattern TEXT NOT NULL, attempted_solution TEXT NOT NULL, root_cause TEXT NOT NULL, files_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL);`);
  const ins = db.prepare('INSERT INTO memories (id, slug, title, summary, category, tags_json, files_json, status, superseded_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  ins.run('m1', 'tech-stack', 'Tech Stack', 'Node 24 native ESM + node:sqlite.', 'architecture', '["node24"]', '["package.json"]', 'active', null, '2026-11-18T10:00:00Z', '2026-11-18T10:00:00Z');
  ins.run('m2', 'adr-d14', 'ADR D14 Canvas', 'Interactive canvas + dual memory.', 'decision', '["adr","canvas"]', '["apps/desktop/src/main.ts"]', 'active', null, '2026-11-19T12:00:00Z', '2026-11-19T12:00:00Z');
  ins.run('m3', null, 'Session Wave 1', 'Implemented dual reader.', 'session', '["session"]', '["packages/memory-bridge/src/index.ts"]', 'active', null, '2026-11-19T13:00:00Z', '2026-11-19T13:00:00Z');
  ins.run('m4', null, 'Bridge Note', 'WAL readers avoid 0-byte DB files.', 'note', '["wal","sqlite"]', '[]', 'active', null, '2026-11-19T14:00:00Z', '2026-11-19T14:00:00Z');
  ins.run('m5', 'old-adr', 'Superseded ADR', 'Old obsolete design.', 'decision', '["legacy"]', '[]', 'superseded', 'm2', '2026-11-17T09:00:00Z', '2026-11-17T09:00:00Z');
  db.prepare('INSERT INTO dead_ends (id, error_pattern, attempted_solution, root_cause, files_json, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    'de-v3', 'EBUSY unlink temp db', 'Ignored handle close', 'SQLite connection stayed open', '["packages/memory-bridge/src/global-memory-reader.ts"]', '2026-11-19T11:00:00Z',
  );
  db.close();
}

function createGlobalDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE global_memories (id TEXT PRIMARY KEY, title TEXT NOT NULL, summary TEXT NOT NULL, category TEXT NOT NULL, tags_json TEXT NOT NULL DEFAULT '[]', tech_stack TEXT NOT NULL DEFAULT '', source_project TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);`);
  const ins = db.prepare('INSERT INTO global_memories (id, title, summary, category, tags_json, tech_stack, source_project, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  ins.run('g1', 'Node 24 Strip Types', 'Use explicit .ts imports without enums.', 'pattern', '["esm","ts"]', 'Node 24', 'D:\\Media\\Projects\\Gemini\\Matrix', '2026-11-18T08:00:00Z', '2026-11-19T15:00:00Z');
  ins.run('g2', 'SQLite WAL Busy Timeout', 'Set PRAGMA busy_timeout = 5000 on readers.', 'architecture', '["sqlite","wal"]', 'SQLite', null, '2026-11-18T07:00:00Z', '2026-11-18T09:00:00Z');
  db.close();
}

test('reads v3.2.0 stores/<slug>-<hash12>.db, global.db, and AG_MEMORY_DATA_DIR overrides', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'matrix-agv3-'));
  const prevEnv = process.env.AG_MEMORY_DATA_DIR;
  try {
    const workspaceDir = join(tempRoot, 'workspaces', 'My Matrix App');
    const dataRoot = join(tempRoot, 'ag-data');
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(join(dataRoot, 'stores'), { recursive: true });

    process.env.AG_MEMORY_DATA_DIR = dataRoot;
    assert.equal(getAgMemoryDataRoot(), dataRoot);
    assert.equal(getAgMemoryDataRoot(join(tempRoot, 'custom-root')), join(tempRoot, 'custom-root'));

    const missingGlobal = readGlobalMemoryDb();
    assert.equal(missingGlobal.available, false);
    assert.equal(existsSync(missingGlobal.dbPath), false);

    const res = resolveAgMemoryStore(workspaceDir);
    assert.equal(res.dbPath, null);
    assert.match(res.storeKey, /^my-matrix-app-[0-9a-f]{12}$/);

    createV3StoreDb(res.expectedStorePath);
    createGlobalDb(join(dataRoot, 'global.db'));

    assert.equal(resolveAgMemoryStorePath(workspaceDir), res.expectedStorePath);
    const proj = listAllProjectMemories(workspaceDir);
    assert.equal(proj.initialized, true);
    assert.equal(proj.dbPath, res.expectedStorePath);
    assert.deepEqual(proj.nodes.map((n) => n.id), ['m4', 'm3', 'm2', 'm1']);
    assert.deepEqual(proj.deadEnds, [{
      id: 'de-v3', errorPattern: 'EBUSY unlink temp db', attemptedSolution: 'Ignored handle close',
      rootCause: 'SQLite connection stayed open', files: ['packages/memory-bridge/src/global-memory-reader.ts'],
      kind: 'error_loop', constraints: [], status: 'ACTIVE', createdAt: '2026-11-19T11:00:00Z',
    }]);

    const glob = readGlobalMemoryDb();
    assert.equal(glob.available, true);
    assert.deepEqual(glob.nodes.map((n) => n.id), ['g1', 'g2']);
    assert.equal(glob.nodes[0].scope, 'global');
    assert.equal(glob.nodes[0].techStack, 'Node 24');
    assert.equal(glob.nodes[1].sourceProject, null);
    assert.deepEqual(glob.nodes[1].files, []);
  } finally {
    if (prevEnv === undefined) delete process.env.AG_MEMORY_DATA_DIR;
    else process.env.AG_MEMORY_DATA_DIR = prevEnv;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('resolves projects_index.json fallback and legacy memory_nodes + dead_ends columns', () => {
  const tempRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'matrix-agidx-')));
  try {
    const dataRoot = join(tempRoot, 'ag-data');
    const wsIndexed = join(tempRoot, 'ws-indexed');
    const wsLegacy = join(tempRoot, 'ws-legacy');
    mkdirSync(join(dataRoot, 'stores'), { recursive: true });
    mkdirSync(wsIndexed, { recursive: true });
    mkdirSync(join(wsLegacy, '.ag-memory-mcp'), { recursive: true });

    const indexedDb = join(dataRoot, 'stores', 'custom-indexed-store.db');
    createV3StoreDb(indexedDb);
    const { expectedStorePath: shadowingDb } = resolveAgMemoryStore(wsIndexed, dataRoot);
    const shadow = new DatabaseSync(shadowingDb); initAgMemorySchema(shadow); shadow.close();
    const wsAlias = join(tempRoot, 'ws-alias'); mkdirSync(wsAlias, { recursive: true });
    const canonicalForIndex = process.platform === 'win32' ? wsIndexed.toUpperCase().replace(/\\/g, '/') : wsIndexed;
    writeFileSync(join(dataRoot, 'stores', 'projects_index.json'), JSON.stringify({
      version: 4,
      projects: { manualKey: { storeKey: 'custom-indexed-store', canonicalPath: canonicalForIndex, aliases: [wsAlias], dbFile: 'custom-indexed-store.db' } },
    }));

    assert.equal(resolveAgMemoryStorePath(wsIndexed, dataRoot), indexedDb);
    assert.equal(resolveAgMemoryStorePath(wsAlias, dataRoot), indexedDb);
    assert.equal(listAllProjectMemories(wsIndexed, { dataRoot }).nodes.length, 4);

    const legacyDbPath = join(wsLegacy, '.ag-memory-mcp', 'memory.db');
    const legacyDb = new DatabaseSync(legacyDbPath);
    initAgMemorySchema(legacyDb);
    legacyDb.prepare("INSERT INTO memory_nodes (id, slug, category, title, summary, tags_json, files_json, created_at, updated_at) VALUES ('leg-1', 'arch', 'architecture', 'Legacy Arch', 'Legacy table row.', '[\"legacy\"]', '[\"src/old.ts\"]', '2026-11-18T01:00:00Z', '2026-11-18T02:00:00Z')").run();
    legacyDb.prepare("INSERT INTO dead_ends (id, error_pattern, attempted_solution, root_cause, files_json, kind, constraints_json, status, created_at) VALUES ('leg-de', 'LEGACY_ERR', 'Skip migration', 'Rejected design', '[\"src/old.ts\"]', 'architectural', '[\"Keep WAL\"]', 'REOPENED', '2026-11-18T03:00:00Z')").run();
    legacyDb.close();

    assert.equal(resolveAgMemoryStorePath(wsLegacy, dataRoot), legacyDbPath);
    const leg = listAllProjectMemories(wsLegacy, { dataRoot });
    assert.equal(leg.initialized, true);
    assert.equal(leg.nodes[0].id, 'leg-1');
    assert.equal(leg.deadEnds[0].kind, 'architectural');
    assert.deepEqual(leg.deadEnds[0].constraints, ['Keep WAL']);
    assert.equal(leg.deadEnds[0].status, 'REOPENED');
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('searchDualScopeMemory filters by scope, category, keyword query, and limit', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'matrix-agdual-'));
  try {
    const dataRoot = join(tempRoot, 'ag-data');
    const workspaceDir = join(tempRoot, 'project-a');
    mkdirSync(join(dataRoot, 'stores'), { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
    const { expectedStorePath } = resolveAgMemoryStore(workspaceDir, dataRoot);
    createV3StoreDb(expectedStorePath);
    createGlobalDb(join(dataRoot, 'global.db'));

    const all = searchDualScopeMemory(workspaceDir, { dataRoot, scope: 'all' });
    assert.equal(all.projectInitialized, true);
    assert.equal(all.globalAvailable, true);
    assert.equal(all.projectNodes.length, 4);
    assert.equal(all.globalNodes.length, 2);
    assert.equal(all.deadEnds.length, 1);

    const projOnly = searchDualScopeMemory(workspaceDir, { dataRoot, scope: 'project', category: 'decision' });
    assert.deepEqual(projOnly.projectNodes.map((n) => n.id), ['m2']);
    assert.deepEqual(projOnly.globalNodes, []);
    assert.deepEqual(projOnly.deadEnds, []);

    const globOnly = searchDualScopeMemory(workspaceDir, { dataRoot, scope: 'global', query: 'node 24' });
    assert.deepEqual(globOnly.projectNodes, []);
    assert.deepEqual(globOnly.deadEnds, []);
    assert.deepEqual(globOnly.globalNodes.map((n) => n.id), ['g1']);

    const walQuery = searchDualScopeMemory(workspaceDir, { dataRoot, query: 'wal sqlite' });
    assert.deepEqual(walQuery.projectNodes.map((n) => n.id), ['m4']);
    assert.deepEqual(walQuery.globalNodes.map((n) => n.id), ['g2']);

    const deadEndCat = searchDualScopeMemory(workspaceDir, { dataRoot, category: 'dead_end', query: 'ebusy' });
    assert.deepEqual(deadEndCat.projectNodes, []);
    assert.deepEqual(deadEndCat.deadEnds.map((d) => d.id), ['de-v3']);

    const limited = searchDualScopeMemory(workspaceDir, { dataRoot, limit: 1 });
    assert.equal(limited.projectNodes.length, 1);
    assert.equal(limited.globalNodes.length, 1);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
