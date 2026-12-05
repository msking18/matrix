/**
 * @fileoverview Idempotent SQLite DDL for Swarm sessions, workers, IPC envelopes,
 * and lossless agent artifacts inside `.matrix/matrix.db`.
 */

/** SQLite DDL statements creating swarm and IPC storage tables and indexes. */
export const SWARM_DDL = `
CREATE TABLE IF NOT EXISTS swarm_sessions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  parent_node_id TEXT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'RUNNING',
  isolation_mode TEXT NOT NULL DEFAULT 'shared',
  budget_usd REAL,
  budget_tokens INTEGER,
  spent_usd REAL NOT NULL DEFAULT 0,
  spent_tokens INTEGER NOT NULL DEFAULT 0,
  max_concurrent_workers INTEGER NOT NULL DEFAULT 4,
  contract_lock_json TEXT,
  merge_report_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_swarm_sessions_scope
  ON swarm_sessions(project_id, parent_node_id);

CREATE TABLE IF NOT EXISTS swarm_workers (
  id TEXT PRIMARY KEY,
  swarm_id TEXT NOT NULL REFERENCES swarm_sessions(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'QUEUED',
  isolation_mode TEXT NOT NULL DEFAULT 'shared',
  task_id TEXT,
  worktree_path TEXT,
  vcs_branch TEXT,
  base_revision_id TEXT,
  edited_files_json TEXT NOT NULL DEFAULT '[]',
  total_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  output_artifact_id TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_swarm_workers_swarm_name
  ON swarm_workers(swarm_id, name);

CREATE TABLE IF NOT EXISTS agent_messages (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  swarm_id TEXT,
  from_agent_id TEXT NOT NULL,
  from_name TEXT NOT NULL,
  to_target TEXT NOT NULL,
  task_id TEXT,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  artifact_ids_json TEXT NOT NULL DEFAULT '[]',
  file_paths_json TEXT NOT NULL DEFAULT '[]',
  round_number INTEGER NOT NULL DEFAULT 1,
  delivered_to_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_messages_routing
  ON agent_messages(swarm_id, to_target, created_at);
CREATE INDEX IF NOT EXISTS idx_agent_messages_project_task
  ON agent_messages(project_id, task_id);

CREATE TABLE IF NOT EXISTS agent_artifacts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  swarm_id TEXT,
  owner_agent_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_artifacts_owner
  ON agent_artifacts(project_id, owner_agent_id);
CREATE INDEX IF NOT EXISTS idx_agent_artifacts_swarm
  ON agent_artifacts(swarm_id, kind);
`;
