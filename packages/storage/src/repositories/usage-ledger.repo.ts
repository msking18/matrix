/**
 * @fileoverview Repository for atomic per-turn LLM usage ledger recording and
 * FinOps spend/token rollup queries across keys, features, and models.
 */

import type {
  AgentRole,
  ProviderId,
  UsageLedgerRecord,
} from '../../../shared-types/src/index.ts';
import type { MatrixDatabase } from '../connection.ts';

/** Daily and monthly spend and token totals for an API key. */
export interface KeyPeriodTotals {
  dailySpendUsd: number;
  monthlySpendUsd: number;
  dailyTokens: number;
  monthlyTokens: number;
}

/** Aggregated spend, token, turn, and dead-end waste totals per conversation node. */
export interface ProjectConversationTotal {
  conversationNodeId: string;
  totalSpendUsd: number;
  totalTokens: number;
  turnCount: number;
  deadEndSpendUsd: number;
}

/** Aggregated efficiency and latency metrics per resolved model within a project. */
export interface ModelEfficiencyRollup {
  modelId: string;
  totalSpendUsd: number;
  totalTokens: number;
  turnCount: number;
  deadEndSpendUsd: number;
  avgLatencyMs: number;
}

type SqlRow = Record<string, unknown>;

function roundUsd(v: unknown): number {
  return Math.round(Number(v) * 1e10) / 1e10;
}

function mapUsageRow(row: SqlRow): UsageLedgerRecord {
  return {
    id: String(row.id),
    timestamp: String(row.timestamp),
    dateDay: String(row.date_day),
    dateMonth: String(row.date_month),
    projectId: String(row.project_id),
    conversationNodeId: String(row.conversation_node_id),
    apiKeyId: row.api_key_id !== null ? String(row.api_key_id) : null,
    provider: row.provider as ProviderId,
    requestedModelId: String(row.requested_model_id),
    modelId: String(row.model_id),
    upstreamProvider: (row.upstream_provider as string | null) ?? null,
    providerGenerationId: (row.provider_generation_id as string | null) ?? null,
    wasModelSwapped: Boolean(row.was_model_swapped),
    role: row.role as AgentRole,
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    cachedReadTokens: Number(row.cached_read_tokens),
    cachedWriteTokens: Number(row.cached_write_tokens),
    reasoningTokens: Number(row.reasoning_tokens),
    totalTokens: Number(row.total_tokens),
    inputCostUsd: Number(row.input_cost_usd ?? 0),
    outputCostUsd: Number(row.output_cost_usd ?? 0),
    cacheDiscountUsd: Number(row.cache_discount_usd ?? 0),
    costUsd: Number(row.cost_usd),
    latencyMs: Number(row.latency_ms),
    wasDeadEnd: Boolean(row.was_dead_end),
  };
}

/**
 * Persistence and analytics repository for the `usage_ledger` table.
 */
export class UsageLedgerRepository {
  readonly #db: MatrixDatabase;

  /**
   * @param db Connected `MatrixDatabase` instance.
   */
  constructor(db: MatrixDatabase) {
    this.#db = db;
  }

  /** Persists a single atomic turn entry into `usage_ledger`. */
  recordUsage(entry: UsageLedgerRecord): void {
    const stmt = this.#db.raw.prepare(`
      INSERT INTO usage_ledger (
        id, timestamp, date_day, date_month, project_id, conversation_node_id,
        api_key_id, provider, requested_model_id, model_id, upstream_provider,
        provider_generation_id, was_model_swapped, role, input_tokens, output_tokens,
        cached_read_tokens, cached_write_tokens, reasoning_tokens, total_tokens,
        input_cost_usd, output_cost_usd, cache_discount_usd, cost_usd, latency_ms, was_dead_end
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      entry.id, entry.timestamp, entry.dateDay, entry.dateMonth,
      entry.projectId, entry.conversationNodeId,
      entry.apiKeyId ?? null, entry.provider, entry.requestedModelId, entry.modelId,
      entry.upstreamProvider ?? null, entry.providerGenerationId ?? null,
      entry.wasModelSwapped ? 1 : 0, entry.role,
      entry.inputTokens, entry.outputTokens, entry.cachedReadTokens,
      entry.cachedWriteTokens, entry.reasoningTokens, entry.totalTokens,
      entry.inputCostUsd ?? 0, entry.outputCostUsd ?? 0, entry.cacheDiscountUsd ?? 0,
      entry.costUsd, entry.latencyMs, entry.wasDeadEnd ? 1 : 0
    );
  }

  /** Computes daily and monthly spend and token totals for an API key in one atomic snapshot. */
  getKeyPeriodTotals(apiKeyId: string, dateDay: string, dateMonth: string): KeyPeriodTotals {
    const row = this.#db.raw
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN date_day = ? THEN cost_usd ELSE 0 END), 0) AS daily_spend,
           COALESCE(SUM(CASE WHEN date_month = ? THEN cost_usd ELSE 0 END), 0) AS monthly_spend,
           COALESCE(SUM(CASE WHEN date_day = ? THEN total_tokens ELSE 0 END), 0) AS daily_tokens,
           COALESCE(SUM(CASE WHEN date_month = ? THEN total_tokens ELSE 0 END), 0) AS monthly_tokens
         FROM usage_ledger WHERE api_key_id = ? AND (date_day = ? OR date_month = ?)`
      )
      .get(dateDay, dateMonth, dateDay, dateMonth, apiKeyId, dateDay, dateMonth) as SqlRow;
    return {
      dailySpendUsd: roundUsd(row.daily_spend),
      monthlySpendUsd: roundUsd(row.monthly_spend),
      dailyTokens: Number(row.daily_tokens),
      monthlyTokens: Number(row.monthly_tokens),
    };
  }

  /** Aggregates spend, tokens, turn count, and dead-end waste grouped by `conversation_node_id`. */
  getProjectConversationTotals(projectId: string, nodeId?: string): ProjectConversationTotal[] {
    const params: string[] = [projectId];
    const nodeClause = nodeId !== undefined ? 'AND conversation_node_id = ?' : '';
    if (nodeId !== undefined) params.push(nodeId);
    const rows = this.#db.raw
      .prepare(
        `SELECT conversation_node_id,
                COALESCE(SUM(cost_usd), 0) AS total_spend_usd,
                COALESCE(SUM(total_tokens), 0) AS total_tokens,
                COUNT(*) AS turn_count,
                COALESCE(SUM(CASE WHEN was_dead_end = 1 THEN cost_usd ELSE 0 END), 0) AS dead_end_spend_usd
         FROM usage_ledger
         WHERE project_id = ? ${nodeClause}
         GROUP BY conversation_node_id
         ORDER BY total_spend_usd DESC, conversation_node_id ASC`
      )
      .all(...params) as SqlRow[];
    return rows.map((row) => ({
      conversationNodeId: String(row.conversation_node_id),
      totalSpendUsd: roundUsd(row.total_spend_usd),
      totalTokens: Number(row.total_tokens),
      turnCount: Number(row.turn_count),
      deadEndSpendUsd: roundUsd(row.dead_end_spend_usd),
    }));
  }

  /** Aggregates spend, token, dead-end, and latency efficiency rollups per resolved model. */
  getModelEfficiencyRollup(projectId: string): ModelEfficiencyRollup[] {
    const rows = this.#db.raw
      .prepare(
        `SELECT model_id,
                COALESCE(SUM(cost_usd), 0) AS total_spend_usd,
                COALESCE(SUM(total_tokens), 0) AS total_tokens,
                COUNT(*) AS turn_count,
                COALESCE(SUM(CASE WHEN was_dead_end = 1 THEN cost_usd ELSE 0 END), 0) AS dead_end_spend_usd,
                COALESCE(AVG(latency_ms), 0) AS avg_latency_ms
         FROM usage_ledger
         WHERE project_id = ?
         GROUP BY model_id
         ORDER BY total_spend_usd DESC, model_id ASC`
      )
      .all(projectId) as SqlRow[];
    return rows.map((row) => ({
      modelId: String(row.model_id),
      totalSpendUsd: roundUsd(row.total_spend_usd),
      totalTokens: Number(row.total_tokens),
      turnCount: Number(row.turn_count),
      deadEndSpendUsd: roundUsd(row.dead_end_spend_usd),
      avgLatencyMs: Number(row.avg_latency_ms),
    }));
  }

  /** Lists usage ledger entries for a project in chronological order, optionally filtered from `sinceIso`. */
  listUsageByProject(projectId: string, sinceIso?: string): UsageLedgerRecord[] {
    const q = sinceIso?.trim();
    const rows = (q
      ? this.#db.raw
          .prepare('SELECT * FROM usage_ledger WHERE project_id = ? AND timestamp >= ? ORDER BY timestamp ASC, id ASC')
          .all(projectId, q)
      : this.#db.raw
          .prepare('SELECT * FROM usage_ledger WHERE project_id = ? ORDER BY timestamp ASC, id ASC')
          .all(projectId)) as SqlRow[];
    return rows.map(mapUsageRow);
  }
}
