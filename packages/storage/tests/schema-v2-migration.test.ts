/**
 * @fileoverview Tests for atomic v1 -> v2 schema migration (removing features & feature_id).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { applyMigrations, MatrixDatabase } from '../src/index.ts';

function seedLegacyV1Database(db: MatrixDatabase): void {
  db.raw.exec(`
    PRAGMA foreign_keys = OFF;
    CREATE TABLE api_keys (
      id TEXT PRIMARY KEY, provider TEXT NOT NULL, label TEXT NOT NULL, encrypted_key BLOB NOT NULL,
      key_hint TEXT NOT NULL, daily_budget_usd REAL NOT NULL, monthly_budget_usd REAL NOT NULL,
      alert_threshold_pct REAL NOT NULL, hard_stop_on_limit INTEGER NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE features (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT,
      status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT
    );
    CREATE TABLE conversation_nodes (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, feature_id TEXT NOT NULL REFERENCES features(id) ON DELETE CASCADE,
      parent_node_id TEXT, node_type TEXT NOT NULL, title TEXT NOT NULL, role TEXT NOT NULL,
      active_provider TEXT NOT NULL, active_model_id TEXT NOT NULL, memory_node_ids_json TEXT NOT NULL,
      status TEXT NOT NULL, created_at TEXT NOT NULL, archived_at TEXT
    );
    CREATE TABLE node_turns (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, feature_id TEXT NOT NULL REFERENCES features(id) ON DELETE CASCADE,
      conversation_node_id TEXT NOT NULL REFERENCES conversation_nodes(id) ON DELETE CASCADE,
      turn_index INTEGER NOT NULL, role TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'COMPLETED',
      provider TEXT NOT NULL, model_id TEXT NOT NULL, content TEXT NOT NULL DEFAULT '',
      reasoning_text TEXT, attachments_json TEXT NOT NULL DEFAULT '[]', skills_json TEXT NOT NULL DEFAULT '[]',
      mcp_tools_json TEXT NOT NULL DEFAULT '[]', checkpoint_id TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
      input_cost_usd REAL NOT NULL DEFAULT 0, output_cost_usd REAL NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, completed_at TEXT
    );
    CREATE TABLE node_turn_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      turn_id TEXT NOT NULL REFERENCES node_turns(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL, event_type TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE usage_ledger (
      id TEXT PRIMARY KEY, timestamp TEXT NOT NULL, date_day TEXT NOT NULL, date_month TEXT NOT NULL,
      project_id TEXT NOT NULL, feature_id TEXT REFERENCES features(id) ON DELETE SET NULL,
      conversation_node_id TEXT NOT NULL, api_key_id TEXT REFERENCES api_keys(id) ON DELETE SET NULL,
      provider TEXT NOT NULL, requested_model_id TEXT NOT NULL, model_id TEXT NOT NULL,
      upstream_provider TEXT, provider_generation_id TEXT,
      was_model_swapped INTEGER NOT NULL DEFAULT 0, role TEXT NOT NULL,
      input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cached_read_tokens INTEGER NOT NULL DEFAULT 0,
      cached_write_tokens INTEGER NOT NULL DEFAULT 0, reasoning_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL, cost_usd REAL NOT NULL, latency_ms INTEGER NOT NULL, was_dead_end INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE provenance_spans (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, feature_id TEXT NOT NULL REFERENCES features(id) ON DELETE CASCADE,
      conversation_node_id TEXT NOT NULL, turn_id TEXT NOT NULL, file_path TEXT NOT NULL,
      start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, ast_symbol_path TEXT,
      line_content_hashes TEXT NOT NULL, author_type TEXT NOT NULL, provider TEXT,
      requested_model_id TEXT, model_id TEXT, upstream_provider TEXT, api_key_id TEXT,
      memory_node_ids TEXT, cost_usd REAL DEFAULT 0, status TEXT DEFAULT 'DIRTY',
      vcs_revision_id TEXT, created_at TEXT NOT NULL
    );
  `);

  db.raw.prepare(`INSERT INTO features VALUES ('f-active', 'p1', 'Active', NULL, 'IN_PROGRESS', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z', NULL)`).run();
  db.raw.prepare(`INSERT INTO features VALUES ('f-arch', 'p1', 'Archived', NULL, 'COMPLETED', '2026-11-01T00:00:00Z', '2026-11-02T00:00:00Z', '2026-11-02T00:00:00Z')`).run();
  db.raw.prepare(`INSERT INTO conversation_nodes VALUES ('n-root', 'p1', 'f-active', NULL, 'FEATURE_ROOT', 'Root', 'planner', 'gemini', 'gemini-2.5-pro', '[]', 'IDLE', '2026-11-01T00:01:00Z', NULL)`).run();
  db.raw.prepare(`INSERT INTO conversation_nodes VALUES ('n-arch', 'p1', 'f-arch', NULL, 'FEATURE_ROOT', 'Arch', 'planner', 'gemini', 'gemini-2.5-pro', '[]', 'IDLE', '2026-11-01T00:02:00Z', NULL)`).run();
  db.raw.prepare(`INSERT INTO node_turns (id, project_id, feature_id, conversation_node_id, turn_index, role, status, provider, model_id, content, created_at) VALUES ('t1', 'p1', 'f-active', 'n-root', 0, 'user', 'COMPLETED', 'gemini', 'gemini-2.5-pro', 'hello', '2026-11-01T00:03:00Z')`).run();
  db.raw.prepare(`INSERT INTO node_turn_events (turn_id, seq, event_type, payload_json, created_at) VALUES ('t1', 1, 'assistant_delta', '{"text":"hi"}', '2026-11-01T00:03:01Z')`).run();
  db.raw.prepare(`INSERT INTO usage_ledger VALUES ('u1', '2026-11-01T00:03:02Z', '2026-11-01', '2026-11', 'p1', 'f-active', 'n-root', NULL, 'gemini', 'gemini-2.5-pro', 'gemini-2.5-pro', NULL, NULL, 0, 'coder', 100, 50, 0, 0, 0, 150, 0.42, 200, 0)`).run();
  db.raw.prepare(`INSERT INTO provenance_spans VALUES ('s1', 'p1', 'f-active', 'n-root', 't1', 'src/a.ts', 1, 5, NULL, '["h1"]', 'LLM', 'gemini', 'gemini-2.5-pro', 'gemini-2.5-pro', NULL, NULL, '[]', 0.42, 'DIRTY', NULL, '2026-11-01T00:03:03Z')`).run();
  db.raw.exec('PRAGMA foreign_keys = ON;');
}

test('migrateToSchemaV2 creates backup, drops features, propagates archive, rewrites FEATURE_ROOT, and preserves events/cost', () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-v2-mig-'));
  const dbPath = join(dir, 'matrix.db');
  const db = new MatrixDatabase(dbPath);
  try {
    seedLegacyV1Database(db);
    applyMigrations(db);

    assert.equal(existsSync(`${dbPath}.pre-v2-backup`), true, 'pre-v2 backup file created');
    const ver = (db.raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    assert.equal(ver, 2);
    assert.deepEqual(db.raw.prepare('PRAGMA foreign_key_check').all(), []);

    const tables = (db.raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>).map((r) => r.name);
    assert.equal(tables.includes('features'), false);

    const rootNode = db.raw.prepare('SELECT node_type, source, read_only FROM conversation_nodes WHERE id = ?').get('n-root') as { node_type: string; source: string; read_only: number };
    assert.deepEqual({ ...rootNode }, { node_type: 'ROOT', source: 'matrix', read_only: 0 });

    const archNode = db.raw.prepare('SELECT archived_at FROM conversation_nodes WHERE id = ?').get('n-arch') as { archived_at: string | null };
    assert.equal(archNode.archived_at, '2026-11-02T00:00:00Z');

    assert.equal((db.raw.prepare('SELECT COUNT(*) AS c FROM node_turn_events').get() as { c: number }).c, 1);
    assert.equal((db.raw.prepare('SELECT cost_usd FROM usage_ledger WHERE id = ?').get('u1') as { cost_usd: number }).cost_usd, 0.42);
    assert.equal((db.raw.prepare('SELECT cost_usd FROM provenance_spans WHERE id = ?').get('s1') as { cost_usd: number }).cost_usd, 0.42);

    applyMigrations(db);
    assert.equal((db.raw.prepare('SELECT COUNT(*) AS c FROM node_turn_events').get() as { c: number }).c, 1);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
