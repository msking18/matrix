/**
 * @fileoverview Idempotent SQLite DDL initialization for Matrix storage tables and indexes
 * matching `docs/03-llm-gateway-and-metering.md` and `docs/04-memory-and-provenance.md`.
 */

import type { MatrixDatabase } from './connection.ts';
import { runColumnMigrations } from './column-migrations.helper.ts';
import { migrateToSchemaV2 } from './schema-v2-migration.helper.ts';
import { TURNS_DDL } from './turns-ddl.ts';
import { TASKS_DDL } from './tasks-ddl.ts';
import { SWARM_DDL } from './swarm-ddl.ts';

const SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY, provider TEXT NOT NULL, label TEXT NOT NULL,
  encrypted_key BLOB NOT NULL, key_hint TEXT NOT NULL,
  daily_budget_usd REAL, monthly_budget_usd REAL,
  remote_credit_limit_usd REAL, remote_credit_remaining_usd REAL, remote_usage_usd REAL,
  last_remote_sync_at TEXT, daily_token_limit INTEGER, monthly_token_limit INTEGER,
  alert_threshold_pct REAL DEFAULT 0.80, hard_stop_on_limit INTEGER DEFAULT 1,
  status TEXT DEFAULT 'ACTIVE', is_free_tier INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_ledger (
  id TEXT PRIMARY KEY, timestamp TEXT NOT NULL, date_day TEXT NOT NULL, date_month TEXT NOT NULL,
  project_id TEXT NOT NULL, conversation_node_id TEXT NOT NULL,
  api_key_id TEXT, provider TEXT NOT NULL,
  requested_model_id TEXT NOT NULL, model_id TEXT NOT NULL,
  upstream_provider TEXT, provider_generation_id TEXT, was_model_swapped INTEGER DEFAULT 0,
  role TEXT NOT NULL, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
  cached_read_tokens INTEGER NOT NULL DEFAULT 0, cached_write_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL,
  input_cost_usd REAL NOT NULL DEFAULT 0, output_cost_usd REAL NOT NULL DEFAULT 0,
  cache_discount_usd REAL NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL, latency_ms INTEGER NOT NULL, was_dead_end INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_usage_key_day ON usage_ledger(api_key_id, date_day);
CREATE INDEX IF NOT EXISTS idx_usage_key_month ON usage_ledger(api_key_id, date_month);
CREATE INDEX IF NOT EXISTS idx_usage_project_node ON usage_ledger(project_id, conversation_node_id);
CREATE INDEX IF NOT EXISTS idx_usage_model ON usage_ledger(model_id, date_month);
CREATE INDEX IF NOT EXISTS idx_usage_project_model ON usage_ledger(project_id, model_id);
CREATE INDEX IF NOT EXISTS idx_usage_project_ts ON usage_ledger(project_id, timestamp, id);
CREATE INDEX IF NOT EXISTS idx_usage_provider_model ON usage_ledger(provider, model_id);

CREATE TABLE IF NOT EXISTS discovered_models (
  id TEXT PRIMARY KEY, api_key_id TEXT REFERENCES api_keys(id),
  provider TEXT NOT NULL, model_id TEXT NOT NULL, display_name TEXT NOT NULL,
  context_window INTEGER NOT NULL, max_output_tokens INTEGER,
  supports_tools INTEGER DEFAULT 1, supports_thinking INTEGER DEFAULT 0,
  supports_caching INTEGER DEFAULT 0, supports_vision INTEGER DEFAULT 0,
  quantization TEXT, estimated_vram_mb INTEGER, is_loaded_in_vram INTEGER DEFAULT 0,
  input_cost_per_1m_usd REAL DEFAULT 0, output_cost_per_1m_usd REAL DEFAULT 0,
  cached_read_cost_per_1m_usd REAL DEFAULT 0, upstream_endpoints_json TEXT,
  is_visible INTEGER NOT NULL DEFAULT 1, default_thinking_level TEXT NOT NULL DEFAULT 'auto',
  last_discovered_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_models_key_provider ON discovered_models(api_key_id, provider);

CREATE TABLE IF NOT EXISTS conversation_nodes (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL,
  parent_node_id TEXT REFERENCES conversation_nodes(id),
  node_type TEXT NOT NULL, title TEXT NOT NULL, role TEXT NOT NULL,
  active_provider TEXT NOT NULL, active_model_id TEXT NOT NULL, active_api_key_id TEXT,
  isolated_workspace_path TEXT, vcs_branch_or_change_id TEXT, checkpoint_tree_hash TEXT,
  cognitive_handoff_md TEXT, memory_node_ids_json TEXT DEFAULT '[]',
  status TEXT DEFAULT 'IDLE', created_at TEXT NOT NULL, archived_at TEXT,
  source TEXT NOT NULL DEFAULT 'matrix', external_id TEXT, read_only INTEGER NOT NULL DEFAULT 0,
  active_thinking_level TEXT NOT NULL DEFAULT 'auto', orchestrate_enabled INTEGER NOT NULL DEFAULT 0,
  orchestration_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_nodes_project ON conversation_nodes(project_id, created_at, id);

CREATE TABLE IF NOT EXISTS conversation_edges (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL,
  source_node_id TEXT NOT NULL REFERENCES conversation_nodes(id),
  target_node_id TEXT NOT NULL REFERENCES conversation_nodes(id),
  edge_type TEXT NOT NULL, metadata_json TEXT, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_edges_source ON conversation_edges(source_node_id);
CREATE INDEX IF NOT EXISTS idx_edges_target ON conversation_edges(target_node_id);

CREATE TABLE IF NOT EXISTS provenance_spans (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL,
  conversation_node_id TEXT NOT NULL, turn_id TEXT NOT NULL,
  file_path TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL,
  ast_symbol_path TEXT, line_content_hashes TEXT NOT NULL, author_type TEXT NOT NULL,
  provider TEXT, requested_model_id TEXT, model_id TEXT, upstream_provider TEXT,
  api_key_id TEXT, memory_node_ids TEXT, cost_usd REAL DEFAULT 0,
  status TEXT DEFAULT 'DIRTY', vcs_revision_id TEXT, created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_prov_file ON provenance_spans(project_id, file_path, status);
CREATE INDEX IF NOT EXISTS idx_prov_node ON provenance_spans(project_id, conversation_node_id);
CREATE INDEX IF NOT EXISTS idx_prov_model ON provenance_spans(project_id, model_id);
CREATE INDEX IF NOT EXISTS idx_prov_project_created ON provenance_spans(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_prov_turn ON provenance_spans(turn_id);
`;

/**
 * Applies idempotent schema migrations (tables and indexes) to the given `MatrixDatabase`.
 *
 * @param db Target `MatrixDatabase` instance.
 */
export function applyMigrations(db: MatrixDatabase): void {
  db.transaction(() => {
    db.raw.exec(SCHEMA_DDL);
    db.raw.exec(TURNS_DDL);
    db.raw.exec(TASKS_DDL);
    db.raw.exec(SWARM_DDL);
  });
  migrateToSchemaV2(db);
  runColumnMigrations(db);
}
