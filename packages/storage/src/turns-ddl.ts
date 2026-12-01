/**
 * @fileoverview Idempotent SQLite DDL for rich node conversation turns and
 * streaming turn execution events (`node_turns` and `node_turn_events`).
 */

/** SQLite DDL statements creating the turn transcript and event tables and indexes. */
export const TURNS_DDL = `
CREATE TABLE IF NOT EXISTS node_turns (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  conversation_node_id TEXT NOT NULL,
  turn_index INTEGER NOT NULL,
  role TEXT NOT NULL,
  status TEXT NOT NULL,
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  content TEXT NOT NULL,
  reasoning_text TEXT,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  skills_json TEXT NOT NULL DEFAULT '[]',
  mcp_tools_json TEXT NOT NULL DEFAULT '[]',
  checkpoint_id TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  input_cost_usd REAL NOT NULL DEFAULT 0,
  output_cost_usd REAL NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_node_turns_node ON node_turns(conversation_node_id, turn_index, created_at);

CREATE TABLE IF NOT EXISTS node_turn_events (
  id TEXT PRIMARY KEY,
  turn_id TEXT NOT NULL REFERENCES node_turns(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  tool_name TEXT,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_turn_events_turn ON node_turn_events(turn_id, seq);
`;
