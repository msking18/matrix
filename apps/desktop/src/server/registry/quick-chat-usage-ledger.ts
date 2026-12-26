/**
 * @fileoverview Global SQLite usage ledger for quick chat turns (`quick_chat_usage_ledger`
 * in `~/.matrix/global.db`) supporting provider/model/conversation FinOps rollups.
 */

import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ProviderId } from '../../../../../packages/shared-types/src/index.ts';
import { migrateSingleLegacyTable } from './quick-chat-store-sql.helper.ts';

/** Input payload for recording or updating a quick chat turn's usage telemetry. */
export interface QuickChatUsageEntry {
  id?: string; turnId: string; conversationId: string; conversationTitle?: string;
  timestamp: string; dateDay?: string; dateMonth?: string; apiKeyId?: string | null;
  provider: ProviderId; requestedModelId?: string; modelId: string;
  inputTokens: number; outputTokens: number; cachedReadTokens?: number; cachedWriteTokens?: number;
  reasoningTokens?: number; totalTokens: number; inputCostUsd?: number; outputCostUsd?: number;
  costUsd: number; latencyMs?: number; status?: string; wasDeadEnd?: boolean;
}

/** Persisted quick chat usage ledger row joined with live conversation title. */
export interface QuickChatUsageRecord {
  id: string; turnId: string; conversationId: string; conversationTitle: string;
  timestamp: string; dateDay: string; dateMonth: string; apiKeyId: string | null;
  provider: ProviderId; requestedModelId: string; modelId: string;
  inputTokens: number; outputTokens: number; cachedReadTokens: number; cachedWriteTokens: number;
  reasoningTokens: number; totalTokens: number; inputCostUsd: number; outputCostUsd: number;
  costUsd: number; latencyMs: number; status: string; wasDeadEnd: boolean;
}

/** Aggregated quick chat spend and token totals. */
export interface QuickChatUsageTotals {
  spendUsd: number; tokens: number; inputTokens: number; outputTokens: number;
  inputCostUsd: number; outputCostUsd: number;
}

type SqlRow = Record<string, unknown>;

const QUICK_CHAT_USAGE_DDL = `
CREATE TABLE IF NOT EXISTS quick_chat_usage_ledger (
  id TEXT PRIMARY KEY, turn_id TEXT UNIQUE NOT NULL, conversation_id TEXT NOT NULL,
  conversation_title TEXT NOT NULL DEFAULT '', timestamp TEXT NOT NULL, date_day TEXT NOT NULL, date_month TEXT NOT NULL,
  api_key_id TEXT, provider TEXT NOT NULL, requested_model_id TEXT NOT NULL, model_id TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
  cached_read_tokens INTEGER NOT NULL DEFAULT 0, cached_write_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0,
  input_cost_usd REAL NOT NULL DEFAULT 0, output_cost_usd REAL NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0, latency_ms INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'COMPLETED', was_dead_end INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_qc_usage_conv ON quick_chat_usage_ledger(conversation_id);
CREATE INDEX IF NOT EXISTS idx_qc_usage_ts ON quick_chat_usage_ledger(timestamp, id);
CREATE INDEX IF NOT EXISTS idx_qc_usage_day ON quick_chat_usage_ledger(date_day);
CREATE INDEX IF NOT EXISTS idx_qc_usage_month ON quick_chat_usage_ledger(date_month);`;

function mapRow(r: SqlRow): QuickChatUsageRecord {
  return {
    id: String(r.id), turnId: String(r.turn_id), conversationId: String(r.conversation_id),
    conversationTitle: String(r.live_title ?? r.conversation_title ?? ''),
    timestamp: String(r.timestamp), dateDay: String(r.date_day), dateMonth: String(r.date_month),
    apiKeyId: r.api_key_id !== null && r.api_key_id !== undefined ? String(r.api_key_id) : null,
    provider: r.provider as ProviderId, requestedModelId: String(r.requested_model_id), modelId: String(r.model_id),
    inputTokens: Number(r.input_tokens ?? 0), outputTokens: Number(r.output_tokens ?? 0),
    cachedReadTokens: Number(r.cached_read_tokens ?? 0), cachedWriteTokens: Number(r.cached_write_tokens ?? 0),
    reasoningTokens: Number(r.reasoning_tokens ?? 0), totalTokens: Number(r.total_tokens ?? 0),
    inputCostUsd: Number(r.input_cost_usd ?? 0), outputCostUsd: Number(r.output_cost_usd ?? 0),
    costUsd: Number(r.cost_usd ?? 0), latencyMs: Number(r.latency_ms ?? 0),
    status: String(r.status ?? 'COMPLETED'), wasDeadEnd: Boolean(r.was_dead_end),
  };
}

/** Persistence and analytics repository for `quick_chat_usage_ledger`. */
export class QuickChatUsageLedger {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    // DEV_COMPAT(MX-141): remove legacy impromptu_usage_ledger migration before v1.0.0 release
    migrateSingleLegacyTable(this.#db, 'impromptu_usage_ledger', 'quick_chat_usage_ledger', [
      'idx_imp_usage_conv', 'idx_imp_usage_ts', 'idx_imp_usage_day', 'idx_imp_usage_month',
    ]);
    this.#db.exec(QUICK_CHAT_USAGE_DDL);
    this.backfillFromTurns();
  }

  private backfillFromTurns(): void {
    const hasTurns = this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'quick_chat_turns'").get();
    if (!hasTurns) return;
    this.#db.exec(`
      INSERT OR IGNORE INTO quick_chat_usage_ledger (
        id, turn_id, conversation_id, conversation_title, timestamp, date_day, date_month,
        api_key_id, provider, requested_model_id, model_id,
        input_tokens, output_tokens, cached_read_tokens, cached_write_tokens, reasoning_tokens,
        total_tokens, input_cost_usd, output_cost_usd, cost_usd, latency_ms, status, was_dead_end
      )
      SELECT 'backfill-' || t.id, t.id, t.conversation_id, COALESCE(c.title, ''),
        t.created_at, substr(t.created_at, 1, 10), substr(t.created_at, 1, 7),
        NULL, t.provider, t.model_id, t.model_id,
        COALESCE(t.input_tokens, 0), COALESCE(t.output_tokens, 0), 0, 0, 0,
        t.total_tokens, COALESCE(t.input_cost_usd, 0), COALESCE(t.output_cost_usd, 0), t.cost_usd, 0, t.status, 0
      FROM quick_chat_turns t LEFT JOIN quick_chat_conversations c ON c.id = t.conversation_id
      WHERE t.total_tokens > 0;`);
  }

  /** Inserts or updates a usage ledger entry keyed by `turn_id`. */
  recordUsage(entry: QuickChatUsageEntry): void {
    const ts = entry.timestamp || new Date().toISOString();
    const dateDay = entry.dateDay || ts.slice(0, 10), dateMonth = entry.dateMonth || ts.slice(0, 7);
    this.#db.prepare(`
      INSERT INTO quick_chat_usage_ledger (
        id, turn_id, conversation_id, conversation_title, timestamp, date_day, date_month,
        api_key_id, provider, requested_model_id, model_id,
        input_tokens, output_tokens, cached_read_tokens, cached_write_tokens, reasoning_tokens,
        total_tokens, input_cost_usd, output_cost_usd, cost_usd, latency_ms, status, was_dead_end
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(turn_id) DO UPDATE SET
        conversation_title = excluded.conversation_title, api_key_id = excluded.api_key_id,
        provider = excluded.provider, requested_model_id = excluded.requested_model_id, model_id = excluded.model_id,
        input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens,
        cached_read_tokens = excluded.cached_read_tokens, cached_write_tokens = excluded.cached_write_tokens,
        reasoning_tokens = excluded.reasoning_tokens, total_tokens = excluded.total_tokens,
        input_cost_usd = excluded.input_cost_usd, output_cost_usd = excluded.output_cost_usd,
        cost_usd = excluded.cost_usd, latency_ms = excluded.latency_ms, status = excluded.status, was_dead_end = excluded.was_dead_end
    `).run(
      entry.id ?? randomUUID(), entry.turnId, entry.conversationId, entry.conversationTitle ?? '',
      ts, dateDay, dateMonth, entry.apiKeyId ?? null, entry.provider,
      entry.requestedModelId ?? entry.modelId, entry.modelId,
      entry.inputTokens, entry.outputTokens, entry.cachedReadTokens ?? 0,
      entry.cachedWriteTokens ?? 0, entry.reasoningTokens ?? 0, entry.totalTokens,
      entry.inputCostUsd ?? 0, entry.outputCostUsd ?? 0, entry.costUsd,
      entry.latencyMs ?? 0, entry.status ?? 'COMPLETED', entry.wasDeadEnd ? 1 : 0,
    );
  }

  /** Lists quick chat usage entries optionally filtered from `sinceIso`, joined with live conversation titles. */
  listUsage(sinceIso?: string): QuickChatUsageRecord[] {
    const q = sinceIso?.trim();
    const base = `SELECT l.*, COALESCE(c.title, l.conversation_title) AS live_title FROM quick_chat_usage_ledger l LEFT JOIN quick_chat_conversations c ON c.id = l.conversation_id`;
    const rows = (q
      ? this.#db.prepare(`${base} WHERE l.timestamp >= ? ORDER BY l.timestamp ASC, l.id ASC`).all(q)
      : this.#db.prepare(`${base} ORDER BY l.timestamp ASC, l.id ASC`).all()) as SqlRow[];
    return rows.map(mapRow);
  }

  /** Aggregates global quick chat spend and token totals optionally filtered from `sinceIso`. */
  getUsageTotals(sinceIso?: string): QuickChatUsageTotals {
    const q = sinceIso?.trim();
    const cols = `COALESCE(SUM(cost_usd), 0) AS spendUsd, COALESCE(SUM(total_tokens), 0) AS tokens, COALESCE(SUM(input_tokens), 0) AS inputTokens, COALESCE(SUM(output_tokens), 0) AS outputTokens, COALESCE(SUM(input_cost_usd), 0) AS inputCostUsd, COALESCE(SUM(output_cost_usd), 0) AS outputCostUsd`;
    const row = (q
      ? this.#db.prepare(`SELECT ${cols} FROM quick_chat_usage_ledger WHERE timestamp >= ?`).get(q)
      : this.#db.prepare(`SELECT ${cols} FROM quick_chat_usage_ledger`).get()) as Record<string, number>;
    return {
      spendUsd: Number(row.spendUsd ?? 0), tokens: Number(row.tokens ?? 0),
      inputTokens: Number(row.inputTokens ?? 0), outputTokens: Number(row.outputTokens ?? 0),
      inputCostUsd: Number(row.inputCostUsd ?? 0), outputCostUsd: Number(row.outputCostUsd ?? 0),
    };
  }
}
