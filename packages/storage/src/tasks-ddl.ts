/**
 * @fileoverview Idempotent SQLite DDL for the workspace task graph (`workspace_tasks`
 * and `task_dependencies`) inside `.matrix/matrix.db`.
 */

/** SQLite DDL statements creating the task graph tables and lookup indexes. */
export const TASKS_DDL = `
CREATE TABLE IF NOT EXISTS workspace_tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  node_id TEXT,
  parent_task_id TEXT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  owner_kind TEXT NOT NULL DEFAULT 'node',
  owner_id TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  result_summary TEXT,
  source_kind TEXT,
  source_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_workspace_tasks_scope
  ON workspace_tasks(project_id, node_id, sort_order);

CREATE TABLE IF NOT EXISTS task_dependencies (
  task_id TEXT NOT NULL REFERENCES workspace_tasks(id) ON DELETE CASCADE,
  blocked_by_task_id TEXT NOT NULL REFERENCES workspace_tasks(id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, blocked_by_task_id)
);
CREATE INDEX IF NOT EXISTS idx_task_dependencies_blocker
  ON task_dependencies(blocked_by_task_id);
`;
