/**
 * @fileoverview DDL, idempotent column migrations, legacy `impromptu_*` table migration,
 * and row mappers for `QuickChatStore`.
 */

import type { DatabaseSync } from 'node:sqlite';
import type { ProviderId, ThinkingLevel } from '../../../../../packages/shared-types/src/index.ts';
import type {
  QuickChatConversationView, PersistedTurnView, TurnStreamEvent, TurnStreamEventType,
} from '../../ipc/harness-contracts.ts';

export type SqlRow = Record<string, unknown>;
export type SqlVal = string | number | null;

export const QUICK_CHAT_DDL = `
CREATE TABLE IF NOT EXISTS quick_chat_conversations (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, provider TEXT NOT NULL, model_id TEXT NOT NULL,
  active_api_key_id TEXT,
  total_cost_usd REAL NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0,
  total_input_tokens INTEGER NOT NULL DEFAULT 0, total_output_tokens INTEGER NOT NULL DEFAULT 0,
  total_input_cost_usd REAL NOT NULL DEFAULT 0, total_output_cost_usd REAL NOT NULL DEFAULT 0,
  archived_at TEXT, promoted_workspace_dir TEXT,
  promoted_node_id TEXT, thinking_level TEXT NOT NULL DEFAULT 'auto', orchestrate_enabled INTEGER NOT NULL DEFAULT 0,
  orchestration_json TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS quick_chat_turns (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES quick_chat_conversations(id) ON DELETE CASCADE,
  turn_index INTEGER NOT NULL, role TEXT NOT NULL, status TEXT NOT NULL, provider TEXT NOT NULL, model_id TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '', reasoning_text TEXT, attachments_json TEXT NOT NULL DEFAULT '[]', skills_json TEXT NOT NULL DEFAULT '[]',
  mcp_tools_json TEXT NOT NULL DEFAULT '[]',
  input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
  input_cost_usd REAL NOT NULL DEFAULT 0, output_cost_usd REAL NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_quick_chat_turns_conv ON quick_chat_turns(conversation_id, turn_index, created_at);
CREATE TABLE IF NOT EXISTS quick_chat_events (
  id TEXT PRIMARY KEY, turn_id TEXT NOT NULL REFERENCES quick_chat_turns(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL, event_type TEXT NOT NULL, tool_name TEXT, payload_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_quick_chat_events_turn ON quick_chat_events(turn_id, seq);`;

const QUICK_CHAT_COLUMN_MIGRATIONS: ReadonlyArray<[string, string, string]> = [
  ['quick_chat_turns', 'input_tokens', 'INTEGER NOT NULL DEFAULT 0'],
  ['quick_chat_turns', 'output_tokens', 'INTEGER NOT NULL DEFAULT 0'],
  ['quick_chat_turns', 'input_cost_usd', 'REAL NOT NULL DEFAULT 0'],
  ['quick_chat_turns', 'output_cost_usd', 'REAL NOT NULL DEFAULT 0'],
  ['quick_chat_conversations', 'total_input_tokens', 'INTEGER NOT NULL DEFAULT 0'],
  ['quick_chat_conversations', 'total_output_tokens', 'INTEGER NOT NULL DEFAULT 0'],
  ['quick_chat_conversations', 'total_input_cost_usd', 'REAL NOT NULL DEFAULT 0'],
  ['quick_chat_conversations', 'total_output_cost_usd', 'REAL NOT NULL DEFAULT 0'],
  ['quick_chat_conversations', 'working_dir', 'TEXT'],
  ['quick_chat_conversations', 'approved_caps_json', "TEXT NOT NULL DEFAULT '[]'"],
  ['quick_chat_conversations', 'thinking_level', "TEXT NOT NULL DEFAULT 'auto'"],
  ['quick_chat_conversations', 'orchestrate_enabled', 'INTEGER NOT NULL DEFAULT 0'],
  ['quick_chat_conversations', 'active_api_key_id', 'TEXT'],
  ['quick_chat_conversations', 'orchestration_json', 'TEXT'],
];

// DEV_COMPAT(MX-141): remove legacy impromptu_* table migration before v1.0.0 release
const LEGACY_TABLE_RENAMES: ReadonlyArray<[string, string]> = [
  ['impromptu_conversations', 'quick_chat_conversations'],
  ['impromptu_turns', 'quick_chat_turns'],
  ['impromptu_events', 'quick_chat_events'],
  ['impromptu_tasks', 'quick_chat_tasks'],
  ['impromptu_usage_ledger', 'quick_chat_usage_ledger'],
];

// DEV_COMPAT(MX-141): remove legacy index drops before v1.0.0 release
const LEGACY_INDEX_DROPS: readonly string[] = [
  'idx_impromptu_turns_conv',
  'idx_impromptu_events_turn',
  'idx_impromptu_tasks_conv',
  'idx_imp_usage_conv',
  'idx_imp_usage_ts',
  'idx_imp_usage_day',
  'idx_imp_usage_month',
];

function tableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function getColumnNames(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>)
    .map((c) => c.name)
    .filter((n): n is string => Boolean(n));
}

function renameOrMergeTable(db: DatabaseSync, oldName: string, newName: string): void {
  const hasOld = tableExists(db, oldName);
  if (!hasOld) return;
  if (!tableExists(db, newName)) {
    db.exec(`ALTER TABLE ${oldName} RENAME TO ${newName};`);
    return;
  }
  const oldCols = getColumnNames(db, oldName);
  const newCols = new Set(getColumnNames(db, newName));
  const common = oldCols.filter((c) => newCols.has(c));
  if (common.length > 0) {
    const colList = common.join(', ');
    db.exec(`INSERT OR IGNORE INTO ${newName} (${colList}) SELECT ${colList} FROM ${oldName};`);
  }
  db.exec(`DROP TABLE ${oldName};`);
}

// DEV_COMPAT(MX-141): remove legacy single-table migration helper before v1.0.0 release
export function migrateSingleLegacyTable(
  db: DatabaseSync,
  oldName: string,
  newName: string,
  oldIndexes: readonly string[] = [],
): void {
  if (!tableExists(db, oldName)) return;
  const fkRow = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys?: number } | undefined;
  const fkWasOn = Boolean(fkRow?.foreign_keys);
  if (fkWasOn) db.exec('PRAGMA foreign_keys = OFF;');
  try {
    renameOrMergeTable(db, oldName, newName);
    for (const idx of oldIndexes) db.exec(`DROP INDEX IF EXISTS ${idx};`);
  } finally {
    if (fkWasOn) db.exec('PRAGMA foreign_keys = ON;');
  }
}

// DEV_COMPAT(MX-141): remove legacy impromptu_* table migration before v1.0.0 release
export function migrateLegacyImpromptuTables(db: DatabaseSync): void {
  const hasAnyLegacy = LEGACY_TABLE_RENAMES.some(([oldName]) => tableExists(db, oldName));
  if (!hasAnyLegacy) return;
  const fkRow = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys?: number } | undefined;
  const fkWasOn = Boolean(fkRow?.foreign_keys);
  if (fkWasOn) db.exec('PRAGMA foreign_keys = OFF;');
  try {
    for (const [oldName, newName] of LEGACY_TABLE_RENAMES) {
      renameOrMergeTable(db, oldName, newName);
    }
    for (const idx of LEGACY_INDEX_DROPS) db.exec(`DROP INDEX IF EXISTS ${idx};`);
  } finally {
    if (fkWasOn) db.exec('PRAGMA foreign_keys = ON;');
  }
}

function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string): void {
  const cols = getColumnNames(db, table);
  if (!cols.includes(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
  }
}

export function initQuickChatSchema(db: DatabaseSync): void {
  migrateLegacyImpromptuTables(db);
  db.exec(QUICK_CHAT_DDL);
  for (const [table, col, def] of QUICK_CHAT_COLUMN_MIGRATIONS) {
    ensureColumn(db, table, col, def);
  }
}

export const parseJson = <T>(raw: unknown, fb: string): T => JSON.parse((raw as string | null) ?? fb) as T;

export const mapConv = (r: SqlRow): QuickChatConversationView => ({
  id: String(r.id), title: String(r.title), provider: r.provider as ProviderId, modelId: String(r.model_id),
  activeApiKeyId: (r.active_api_key_id as string | null) ?? null,
  totalCostUsd: Number(r.total_cost_usd ?? 0), totalTokens: Number(r.total_tokens ?? 0),
  totalInputTokens: Number(r.total_input_tokens ?? 0), totalOutputTokens: Number(r.total_output_tokens ?? 0),
  totalInputCostUsd: Number(r.total_input_cost_usd ?? 0), totalOutputCostUsd: Number(r.total_output_cost_usd ?? 0),
  archivedAt: (r.archived_at as string | null) ?? null,
  workingDir: (r.working_dir as string | null) ?? null,
  approvedCapabilities: parseJson<string[]>(r.approved_caps_json, '[]'),
  promotedWorkspaceDir: (r.promoted_workspace_dir as string | null) ?? null,
  promotedNodeId: (r.promoted_node_id as string | null) ?? null,
  thinkingLevel: (r.thinking_level as ThinkingLevel | null) ?? 'auto',
  orchestrateEnabled: Boolean(r.orchestrate_enabled),
  ...(r.orchestration_json ? { orchestrationOverride: parseJson(r.orchestration_json, 'null') } : {}),
  createdAt: String(r.created_at), updatedAt: String(r.updated_at),
});

export const mapEvt = (r: SqlRow): TurnStreamEvent => ({
  runId: String(r.turn_id), turnId: String(r.turn_id), seq: Number(r.seq),
  eventType: r.event_type as TurnStreamEventType,
  ...(r.tool_name != null ? { toolName: String(r.tool_name) } : {}),
  payload: parseJson<Record<string, unknown>>(r.payload_json, '{}'), createdAt: String(r.created_at),
});

export const mapTurn = (r: SqlRow): PersistedTurnView => ({
  id: String(r.id), turnIndex: Number(r.turn_index), role: r.role as PersistedTurnView['role'],
  status: String(r.status), provider: r.provider as ProviderId, modelId: String(r.model_id),
  content: String(r.content), ...(r.reasoning_text != null ? { reasoningText: String(r.reasoning_text) } : {}),
  attachments: parseJson<PersistedTurnView['attachments']>(r.attachments_json, '[]'),
  skills: parseJson<string[]>(r.skills_json, '[]'), mcpTools: parseJson<string[]>(r.mcp_tools_json, '[]'),
  inputTokens: Number(r.input_tokens ?? 0), outputTokens: Number(r.output_tokens ?? 0),
  inputCostUsd: Number(r.input_cost_usd ?? 0), outputCostUsd: Number(r.output_cost_usd ?? 0),
  costUsd: Number(r.cost_usd ?? 0), totalTokens: Number(r.total_tokens ?? 0),
  createdAt: String(r.created_at), ...(r.completed_at != null ? { completedAt: String(r.completed_at) } : {}),
});
