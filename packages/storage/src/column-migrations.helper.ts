/**
 * @fileoverview Additive idempotent column migrations for `@matrix/storage` SQLite tables.
 */

import type { MatrixDatabase } from './connection.ts';

/** Ensures a column exists on the target table, issuing an idempotent `ALTER TABLE ADD COLUMN`. */
export function ensureColumn(
  db: MatrixDatabase,
  table: string,
  column: string,
  definition: string,
): void {
  const cols = db.raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
  if (cols.length > 0 && !cols.some((c) => c.name === column)) {
    db.raw.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
  }
}

/** Ordered list of additive column migrations applied to existing SQLite databases. */
export const COLUMN_MIGRATIONS: ReadonlyArray<[string, string, string]> = [
  ['api_keys', 'is_free_tier', 'INTEGER NOT NULL DEFAULT 0'],
  ['usage_ledger', 'input_cost_usd', 'REAL NOT NULL DEFAULT 0'],
  ['usage_ledger', 'output_cost_usd', 'REAL NOT NULL DEFAULT 0'],
  ['usage_ledger', 'cache_discount_usd', 'REAL NOT NULL DEFAULT 0'],
  ['node_turns', 'input_tokens', 'INTEGER NOT NULL DEFAULT 0'],
  ['node_turns', 'output_tokens', 'INTEGER NOT NULL DEFAULT 0'],
  ['node_turns', 'input_cost_usd', 'REAL NOT NULL DEFAULT 0'],
  ['node_turns', 'output_cost_usd', 'REAL NOT NULL DEFAULT 0'],
  ['conversation_nodes', 'archived_at', 'TEXT'],
  ['discovered_models', 'is_visible', 'INTEGER NOT NULL DEFAULT 1'],
  ['discovered_models', 'default_thinking_level', "TEXT NOT NULL DEFAULT 'auto'"],
  ['conversation_nodes', 'source', "TEXT NOT NULL DEFAULT 'matrix'"],
  ['conversation_nodes', 'external_id', 'TEXT'],
  ['conversation_nodes', 'read_only', 'INTEGER NOT NULL DEFAULT 0'],
  ['conversation_nodes', 'active_thinking_level', "TEXT NOT NULL DEFAULT 'auto'"],
  ['conversation_nodes', 'orchestrate_enabled', 'INTEGER NOT NULL DEFAULT 0'],
  ['conversation_nodes', 'orchestration_json', 'TEXT'],
];

/** Applies all additive column migrations inside a single SQLite transaction. */
export function runColumnMigrations(db: MatrixDatabase): void {
  db.transaction(() => {
    for (const [table, col, def] of COLUMN_MIGRATIONS) {
      ensureColumn(db, table, col, def);
    }
  });
}
