/**
 * @fileoverview Atomic SQLite v1 -> v2 schema migration removing `features` and
 * `feature_id` across `conversation_nodes`, `node_turns`, `usage_ledger`, and `provenance_spans`.
 */
import { copyFileSync, existsSync } from 'node:fs';
import type { MatrixDatabase } from './connection.ts';
import { ensureColumn } from './column-migrations.helper.ts';

const LEGACY_COLUMNS: ReadonlyArray<[string, string, string]> = [
  ['api_keys', 'is_free_tier', 'INTEGER NOT NULL DEFAULT 0'],
  ['usage_ledger', 'upstream_provider', 'TEXT'],
  ['usage_ledger', 'provider_generation_id', 'TEXT'],
  ['usage_ledger', 'input_cost_usd', 'REAL NOT NULL DEFAULT 0'],
  ['usage_ledger', 'output_cost_usd', 'REAL NOT NULL DEFAULT 0'],
  ['usage_ledger', 'cache_discount_usd', 'REAL NOT NULL DEFAULT 0'],
  ['node_turns', 'input_tokens', 'INTEGER NOT NULL DEFAULT 0'],
  ['node_turns', 'output_tokens', 'INTEGER NOT NULL DEFAULT 0'],
  ['node_turns', 'input_cost_usd', 'REAL NOT NULL DEFAULT 0'],
  ['node_turns', 'output_cost_usd', 'REAL NOT NULL DEFAULT 0'],
  ['features', 'archived_at', 'TEXT'],
  ['conversation_nodes', 'active_api_key_id', 'TEXT'],
  ['conversation_nodes', 'isolated_workspace_path', 'TEXT'],
  ['conversation_nodes', 'vcs_branch_or_change_id', 'TEXT'],
  ['conversation_nodes', 'checkpoint_tree_hash', 'TEXT'],
  ['conversation_nodes', 'cognitive_handoff_md', 'TEXT'],
  ['conversation_nodes', 'archived_at', 'TEXT'],
  ['conversation_nodes', 'source', "TEXT NOT NULL DEFAULT 'matrix'"],
  ['conversation_nodes', 'external_id', 'TEXT'],
  ['conversation_nodes', 'read_only', 'INTEGER NOT NULL DEFAULT 0'],
];

const V2_REBUILD_DDL = `
CREATE TABLE conversation_nodes_v2 (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL,
  parent_node_id TEXT REFERENCES conversation_nodes(id),
  node_type TEXT NOT NULL, title TEXT NOT NULL, role TEXT NOT NULL,
  active_provider TEXT NOT NULL, active_model_id TEXT NOT NULL, active_api_key_id TEXT,
  isolated_workspace_path TEXT, vcs_branch_or_change_id TEXT, checkpoint_tree_hash TEXT,
  cognitive_handoff_md TEXT, memory_node_ids_json TEXT DEFAULT '[]',
  status TEXT DEFAULT 'IDLE', created_at TEXT NOT NULL, archived_at TEXT,
  source TEXT NOT NULL DEFAULT 'matrix', external_id TEXT, read_only INTEGER NOT NULL DEFAULT 0
);
INSERT INTO conversation_nodes_v2 (
  id, project_id, parent_node_id, node_type, title, role, active_provider, active_model_id,
  active_api_key_id, isolated_workspace_path, vcs_branch_or_change_id, checkpoint_tree_hash,
  cognitive_handoff_md, memory_node_ids_json, status, created_at, archived_at, source, external_id, read_only
)
SELECT
  id, project_id, parent_node_id, node_type, title, role, active_provider, active_model_id,
  active_api_key_id, isolated_workspace_path, vcs_branch_or_change_id, checkpoint_tree_hash,
  cognitive_handoff_md, memory_node_ids_json, status, created_at, archived_at, source, external_id, read_only
FROM conversation_nodes;
DROP TABLE conversation_nodes;
ALTER TABLE conversation_nodes_v2 RENAME TO conversation_nodes;
CREATE INDEX IF NOT EXISTS idx_nodes_project ON conversation_nodes(project_id, created_at, id);

CREATE TABLE node_turns_v2 (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, conversation_node_id TEXT NOT NULL,
  turn_index INTEGER NOT NULL, role TEXT NOT NULL, status TEXT NOT NULL,
  provider TEXT NOT NULL, model_id TEXT NOT NULL, content TEXT NOT NULL, reasoning_text TEXT,
  attachments_json TEXT NOT NULL DEFAULT '[]', skills_json TEXT NOT NULL DEFAULT '[]',
  mcp_tools_json TEXT NOT NULL DEFAULT '[]', checkpoint_id TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
  input_cost_usd REAL NOT NULL DEFAULT 0, output_cost_usd REAL NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, completed_at TEXT
);
INSERT INTO node_turns_v2 (
  id, project_id, conversation_node_id, turn_index, role, status, provider, model_id,
  content, reasoning_text, attachments_json, skills_json, mcp_tools_json, checkpoint_id,
  input_tokens, output_tokens, input_cost_usd, output_cost_usd, cost_usd, total_tokens, created_at, completed_at
)
SELECT
  id, project_id, conversation_node_id, turn_index, role, status, provider, model_id,
  content, reasoning_text, attachments_json, skills_json, mcp_tools_json, checkpoint_id,
  input_tokens, output_tokens, input_cost_usd, output_cost_usd, cost_usd, total_tokens, created_at, completed_at
FROM node_turns;
DROP TABLE node_turns;
ALTER TABLE node_turns_v2 RENAME TO node_turns;
CREATE INDEX IF NOT EXISTS idx_node_turns_node ON node_turns(conversation_node_id, turn_index, created_at);

CREATE TABLE usage_ledger_v2 (
  id TEXT PRIMARY KEY, timestamp TEXT NOT NULL, date_day TEXT NOT NULL, date_month TEXT NOT NULL,
  project_id TEXT NOT NULL, conversation_node_id TEXT NOT NULL, api_key_id TEXT, provider TEXT NOT NULL,
  requested_model_id TEXT NOT NULL, model_id TEXT NOT NULL, upstream_provider TEXT,
  provider_generation_id TEXT, was_model_swapped INTEGER DEFAULT 0, role TEXT NOT NULL,
  input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
  cached_read_tokens INTEGER NOT NULL DEFAULT 0, cached_write_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL,
  input_cost_usd REAL NOT NULL DEFAULT 0, output_cost_usd REAL NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL, latency_ms INTEGER NOT NULL, was_dead_end INTEGER NOT NULL DEFAULT 0
);
INSERT INTO usage_ledger_v2 (
  id, timestamp, date_day, date_month, project_id, conversation_node_id, api_key_id, provider,
  requested_model_id, model_id, upstream_provider, provider_generation_id, was_model_swapped, role,
  input_tokens, output_tokens, cached_read_tokens, cached_write_tokens, reasoning_tokens, total_tokens,
  input_cost_usd, output_cost_usd, cost_usd, latency_ms, was_dead_end
)
SELECT
  id, timestamp, date_day, date_month, project_id, conversation_node_id, api_key_id, provider,
  requested_model_id, model_id, upstream_provider, provider_generation_id, was_model_swapped, role,
  input_tokens, output_tokens, cached_read_tokens, cached_write_tokens, reasoning_tokens, total_tokens,
  input_cost_usd, output_cost_usd, cost_usd, latency_ms, was_dead_end
FROM usage_ledger;
DROP TABLE usage_ledger;
ALTER TABLE usage_ledger_v2 RENAME TO usage_ledger;
CREATE INDEX IF NOT EXISTS idx_usage_key_day ON usage_ledger(api_key_id, date_day);
CREATE INDEX IF NOT EXISTS idx_usage_key_month ON usage_ledger(api_key_id, date_month);
CREATE INDEX IF NOT EXISTS idx_usage_project_node ON usage_ledger(project_id, conversation_node_id);
CREATE INDEX IF NOT EXISTS idx_usage_model ON usage_ledger(model_id, date_month);
CREATE INDEX IF NOT EXISTS idx_usage_project_model ON usage_ledger(project_id, model_id);
CREATE INDEX IF NOT EXISTS idx_usage_project_ts ON usage_ledger(project_id, timestamp, id);

CREATE TABLE provenance_spans_v2 (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, conversation_node_id TEXT NOT NULL, turn_id TEXT NOT NULL,
  file_path TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL,
  ast_symbol_path TEXT, line_content_hashes TEXT NOT NULL, author_type TEXT NOT NULL,
  provider TEXT, requested_model_id TEXT, model_id TEXT, upstream_provider TEXT,
  api_key_id TEXT, memory_node_ids TEXT, cost_usd REAL DEFAULT 0,
  status TEXT DEFAULT 'DIRTY', vcs_revision_id TEXT, created_at TEXT NOT NULL
);
INSERT INTO provenance_spans_v2 (
  id, project_id, conversation_node_id, turn_id, file_path, start_line, end_line, ast_symbol_path,
  line_content_hashes, author_type, provider, requested_model_id, model_id, upstream_provider,
  api_key_id, memory_node_ids, cost_usd, status, vcs_revision_id, created_at
)
SELECT
  id, project_id, conversation_node_id, turn_id, file_path, start_line, end_line, ast_symbol_path,
  line_content_hashes, author_type, provider, requested_model_id, model_id, upstream_provider,
  api_key_id, memory_node_ids, cost_usd, status, vcs_revision_id, created_at
FROM provenance_spans;
DROP TABLE provenance_spans;
ALTER TABLE provenance_spans_v2 RENAME TO provenance_spans;
CREATE INDEX IF NOT EXISTS idx_prov_file ON provenance_spans(project_id, file_path, status);
CREATE INDEX IF NOT EXISTS idx_prov_node ON provenance_spans(project_id, conversation_node_id);
CREATE INDEX IF NOT EXISTS idx_prov_model ON provenance_spans(project_id, model_id);
DROP TABLE IF EXISTS features;
`;

function hasLegacyFeatureSchema(db: MatrixDatabase): boolean {
  const hasFeat = Boolean(db.raw.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'features'").get());
  if (hasFeat) return true;
  for (const t of ['conversation_nodes', 'node_turns', 'usage_ledger', 'provenance_spans']) {
    const cols = db.raw.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name?: string }>;
    if (cols.some((c) => c.name === 'feature_id')) return true;
  }
  const fks = db.raw.prepare('PRAGMA foreign_key_list(usage_ledger)').all() as Array<{ table?: string }>;
  return fks.some((fk) => fk.table === 'api_keys');
}

/** Migrates legacy v1 workspace SQLite databases to v2 (workspace-native, no `features`/`feature_id`). */
export function migrateToSchemaV2(db: MatrixDatabase): void {
  const ver = (db.raw.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined)?.user_version ?? 0;
  if (ver >= 2) return;
  if (!hasLegacyFeatureSchema(db)) { db.raw.exec('PRAGMA user_version = 2;'); return; }

  const p = db.path;
  if (p && p !== ':memory:' && !p.startsWith('file:') && existsSync(p)) {
    db.raw.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    const backup = `${p}.pre-v2-backup`;
    if (!existsSync(backup)) copyFileSync(p, backup);
  }

  db.transaction(() => {
    for (const [table, col, def] of LEGACY_COLUMNS) ensureColumn(db, table, col, def);
  });

  db.raw.exec('PRAGMA foreign_keys = OFF;');
  const fkState = (db.raw.prepare('PRAGMA foreign_keys').get() as { foreign_keys?: number } | undefined)?.foreign_keys ?? 1;
  if (fkState !== 0) { db.raw.exec('PRAGMA foreign_keys = ON;'); throw new Error('Failed to disable SQLite foreign_keys prior to v2 migration'); }

  try {
    db.transaction(() => {
      const hasFeat = Boolean(db.raw.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'features'").get());
      if (hasFeat) {
        db.raw.exec(`
          UPDATE conversation_nodes SET archived_at = (
            SELECT f.archived_at FROM features f WHERE f.id = conversation_nodes.feature_id
          ) WHERE archived_at IS NULL AND EXISTS (
            SELECT 1 FROM features f WHERE f.id = conversation_nodes.feature_id AND f.archived_at IS NOT NULL
          );
        `);
      }
      db.raw.exec(`UPDATE conversation_nodes SET node_type = 'ROOT' WHERE node_type = 'FEATURE_ROOT';`);
      db.raw.exec(V2_REBUILD_DDL);
      const fkViolations = db.raw.prepare('PRAGMA foreign_key_check').all();
      if (fkViolations.length > 0) throw new Error(`SQLite v2 migration foreign_key_check failed (${fkViolations.length} violation(s))`);
      db.raw.exec('PRAGMA user_version = 2;');
    });
  } finally {
    db.raw.exec('PRAGMA foreign_keys = ON;');
  }
}
