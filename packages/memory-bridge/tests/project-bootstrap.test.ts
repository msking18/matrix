/**
 * @fileoverview Unit tests for deterministic `.ag-memory-mcp` project memory bootstrap
 * (`ensureProjectMemoryInitialized`) and idempotency guarantees.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  AgMemorySqliteReader,
  ensureProjectMemoryInitialized,
  listAllProjectMemories,
} from '../src/index.ts';

test('ensureProjectMemoryInitialized creates store, projects_index.json, and is idempotent', () => {
  const root = mkdtempSync(join(tmpdir(), 'matrix-mem-boot-'));
  const dataRoot = join(root, 'ag-data');
  const workspace = join(root, 'my-app');
  mkdirSync(join(workspace, 'src'), { recursive: true });
  writeFileSync(
    join(workspace, 'package.json'),
    JSON.stringify({
      name: 'my-app',
      type: 'module',
      main: 'src/index.ts',
      scripts: { test: 'node --test', build: 'tsc' },
      dependencies: { zod: '^3.0.0' },
    }),
  );
  writeFileSync(join(workspace, 'src', 'index.ts'), 'export const hello = 1;\n');

  // Pre-seed another project in projects_index.json to verify it is preserved
  mkdirSync(join(dataRoot, 'stores'), { recursive: true });
  writeFileSync(
    join(dataRoot, 'stores', 'projects_index.json'),
    JSON.stringify({ projects: { 'other-1234': { canonicalPath: '/tmp/other', dbFile: 'other-1234.db' } } }),
  );

  try {
    const first = ensureProjectMemoryInitialized(workspace, { dataRoot, projectName: 'My App' });
    assert.equal(first.created, true);
    assert.equal(first.alreadyInitialized, false);
    assert.equal(first.seededCount, 3);
    assert.ok(existsSync(first.dbPath));

    const indexJson = JSON.parse(readFileSync(join(dataRoot, 'stores', 'projects_index.json'), 'utf8')) as {
      projects: Record<string, { dbFile: string }>;
    };
    assert.ok(indexJson.projects['other-1234'], 'existing project entry must be preserved');

    const listed = listAllProjectMemories(workspace, { dataRoot });
    assert.equal(listed.initialized, true);
    assert.equal(listed.nodes.length, 3);

    const reader = new AgMemorySqliteReader(first.dbPath);
    try {
      const hydrated = reader.getHydratedStatus(workspace);
      assert.equal(hydrated.initialized, true);
      assert.equal(hydrated.architectureNodes.length, 3);
    } finally {
      reader.close();
    }

    // Insert a custom memory and verify second call is idempotent and preserves it
    const db = new DatabaseSync(first.dbPath);
    try {
      db.prepare(`
        INSERT INTO memory_nodes (id, slug, category, title, summary, tags_json, files_json, created_at, updated_at)
        VALUES ('custom-1', 'custom', 'pattern', 'Custom Pattern', 'Keep me', '[]', '[]', '2026-11-21T00:00:00Z', '2026-11-21T00:00:00Z')
      `).run();
    } finally {
      db.close();
    }

    const second = ensureProjectMemoryInitialized(workspace, { dataRoot });
    assert.equal(second.created, false);
    assert.equal(second.alreadyInitialized, true);
    assert.equal(second.seededCount, 0);

    const afterSecond = listAllProjectMemories(workspace, { dataRoot });
    assert.equal(afterSecond.nodes.length, 4);
    assert.ok(afterSecond.nodes.some((n) => n.id === 'custom-1'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ensureProjectMemoryInitialized handles empty scratch workspace cleanly', () => {
  const root = mkdtempSync(join(tmpdir(), 'matrix-mem-empty-'));
  const dataRoot = join(root, 'ag-data');
  const workspace = join(root, 'scratch');
  mkdirSync(workspace, { recursive: true });
  try {
    const res = ensureProjectMemoryInitialized(workspace, { dataRoot });
    assert.equal(res.created, true);
    assert.equal(res.seededCount, 3);
    const listed = listAllProjectMemories(workspace, { dataRoot });
    assert.equal(listed.initialized, true);
    assert.ok(listed.nodes.some((n) => n.summary.includes('Empty / Scratch Workspace')));
    const stackNode = listed.nodes.find((n) => n.id === 'arch-tech-stack');
    assert.ok(stackNode?.tags.includes('bootstrap-empty'));

    writeFileSync(join(workspace, 'package.json'), JSON.stringify({ name: 'scaffolded-app', scripts: { dev: 'vite' }, dependencies: { react: '^19.0.0' } }), 'utf8');
    mkdirSync(join(workspace, 'src'), { recursive: true });
    writeFileSync(join(workspace, 'src', 'index.ts'), 'export const ok = true;\n', 'utf8');

    const refreshed = ensureProjectMemoryInitialized(workspace, { dataRoot });
    assert.equal(refreshed.alreadyInitialized, false);
    assert.equal(refreshed.seededCount, 3);
    const afterRefresh = listAllProjectMemories(workspace, { dataRoot });
    const refreshedStack = afterRefresh.nodes.find((n) => n.id === 'arch-tech-stack');
    assert.ok(refreshedStack?.summary.includes('package.json'));
    assert.ok(!refreshedStack?.tags.includes('bootstrap-empty'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
