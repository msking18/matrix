/**
 * @fileoverview Shared SQLite cost recalculation utilities for project `usage_ledger`
 * / `node_turns` and global `quick_chat_usage_ledger` (non-free cloud models only).
 */
import type { DatabaseSync } from 'node:sqlite';
import { calculateTurnCost, getModelPricing, type ModelPricing } from '../../../../../packages/metering/src/index.ts';
import type { ApiKeyRecord, ProviderId } from '../../../../../packages/shared-types/src/index.ts';

const LOCAL_PROVIDERS = new Set<string>(['ollama', 'lm-studio', 'llama-cpp', 'vllm']);
const isFreeCloudModel = (provider: string, modelId: string): boolean => (
  LOCAL_PROVIDERS.has(provider) || modelId.endsWith(':free') || modelId === 'openrouter/free'
);

interface LedgerSqlRow {
  id: string; api_key_id: string | null; provider: string; model_id: string;
  input_tokens: number; output_tokens: number; cached_read_tokens: number;
  cached_write_tokens: number; reasoning_tokens: number; total_tokens: number; cost_usd: number;
}

export interface RecomputeCostParams {
  db: DatabaseSync;
  customCatalog?: Record<string, ModelPricing>;
  keys: ApiKeyRecord[];
  targetModel?: { provider: ProviderId; modelId: string } | null;
}

/** Recalculates USD costs on non-free cloud rows in a workspace `usage_ledger` and `node_turns`. */
export function recomputeWorkspaceUsageCosts(params: RecomputeCostParams): number {
  const { db, customCatalog, keys, targetModel } = params;
  const freeKeyIds = new Set(keys.filter((k) => k.isFreeTier).map((k) => k.id));
  const where = targetModel ? 'WHERE provider = ? AND model_id = ? AND total_tokens > 0' : 'WHERE cost_usd <= 0 AND total_tokens > 0';
  const rows = (targetModel
    ? db.prepare(`SELECT id, api_key_id, provider, model_id, input_tokens, output_tokens, cached_read_tokens, cached_write_tokens, reasoning_tokens, total_tokens, cost_usd FROM usage_ledger ${where}`).all(targetModel.provider, targetModel.modelId)
    : db.prepare(`SELECT id, api_key_id, provider, model_id, input_tokens, output_tokens, cached_read_tokens, cached_write_tokens, reasoning_tokens, total_tokens, cost_usd FROM usage_ledger ${where}`).all()
  ) as unknown as LedgerSqlRow[];
  const updLedger = db.prepare('UPDATE usage_ledger SET input_cost_usd = ?, output_cost_usd = ?, cost_usd = ? WHERE id = ?');
  const updTurn = db.prepare('UPDATE node_turns SET input_cost_usd = ?, output_cost_usd = ?, cost_usd = ? WHERE id = ?');
  let updated = 0;
  for (const r of rows) {
    if (isFreeCloudModel(r.provider, r.model_id) || (r.api_key_id && freeKeyIds.has(r.api_key_id))) continue;
    const pricing = getModelPricing(r.provider as ProviderId, r.model_id, customCatalog);
    if (pricing.inputPer1mUsd <= 0 && pricing.outputPer1mUsd <= 0) continue;
    const calc = calculateTurnCost({
      inputTokens: r.input_tokens, outputTokens: r.output_tokens,
      cachedReadTokens: r.cached_read_tokens, cachedWriteTokens: r.cached_write_tokens, reasoningTokens: r.reasoning_tokens,
    }, pricing, { singleRequest: false });
    if (Math.abs(calc.costUsd - r.cost_usd) < 1e-10) continue;
    updLedger.run(calc.inputCostUsd, calc.outputCostUsd, calc.costUsd, r.id);
    if (r.id.startsWith('use-')) updTurn.run(calc.inputCostUsd, calc.outputCostUsd, calc.costUsd, r.id.slice(4));
    updated++;
  }
  return updated;
}

/** Recalculates USD costs on non-free cloud rows in `quick_chat_usage_ledger`. */
export function recomputeQuickChatUsageCosts(params: RecomputeCostParams): number {
  const { db, customCatalog, keys, targetModel } = params;
  const freeKeyIds = new Set(keys.filter((k) => k.isFreeTier).map((k) => k.id));
  const where = targetModel ? 'WHERE provider = ? AND model_id = ? AND total_tokens > 0' : 'WHERE cost_usd <= 0 AND total_tokens > 0';
  const rows = (targetModel
    ? db.prepare(`SELECT id, api_key_id, provider, model_id, input_tokens, output_tokens, cached_read_tokens, cached_write_tokens, reasoning_tokens, total_tokens, cost_usd FROM quick_chat_usage_ledger ${where}`).all(targetModel.provider, targetModel.modelId)
    : db.prepare(`SELECT id, api_key_id, provider, model_id, input_tokens, output_tokens, cached_read_tokens, cached_write_tokens, reasoning_tokens, total_tokens, cost_usd FROM quick_chat_usage_ledger ${where}`).all()
  ) as unknown as LedgerSqlRow[];
  const upd = db.prepare('UPDATE quick_chat_usage_ledger SET input_cost_usd = ?, output_cost_usd = ?, cost_usd = ? WHERE id = ?');
  let updated = 0;
  for (const r of rows) {
    if (isFreeCloudModel(r.provider, r.model_id) || (r.api_key_id && freeKeyIds.has(r.api_key_id))) continue;
    const pricing = getModelPricing(r.provider as ProviderId, r.model_id, customCatalog);
    if (pricing.inputPer1mUsd <= 0 && pricing.outputPer1mUsd <= 0) continue;
    const calc = calculateTurnCost({
      inputTokens: r.input_tokens, outputTokens: r.output_tokens,
      cachedReadTokens: r.cached_read_tokens, cachedWriteTokens: r.cached_write_tokens, reasoningTokens: r.reasoning_tokens,
    }, pricing, { singleRequest: false });
    if (Math.abs(calc.costUsd - r.cost_usd) < 1e-10) continue;
    upd.run(calc.inputCostUsd, calc.outputCostUsd, calc.costUsd, r.id);
    updated++;
  }
  return updated;
}

/** Backfills $0.00 active LLM provenance spans from recorded `node_turns` / `usage_ledger` costs. */
export function backfillProvenanceSpanCosts(db: DatabaseSync): number {
  const hasSpans = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'provenance_spans'").get();
  if (!hasSpans) return 0;
  const turnRows = db.prepare(
    `SELECT DISTINCT turn_id FROM provenance_spans WHERE author_type = 'LLM' AND status IN ('DIRTY', 'COMMITTED') AND cost_usd <= 0 AND turn_id IS NOT NULL AND turn_id != ''`,
  ).all() as Array<{ turn_id: string }>;
  if (turnRows.length === 0) return 0;
  const getTurnCost = db.prepare('SELECT cost_usd FROM node_turns WHERE id = ?');
  const getUsageCost = db.prepare('SELECT cost_usd FROM usage_ledger WHERE id = ?');
  const getSpans = db.prepare(`SELECT id, start_line, end_line FROM provenance_spans WHERE turn_id = ? AND author_type = 'LLM' AND status IN ('DIRTY', 'COMMITTED')`);
  const updSpan = db.prepare('UPDATE provenance_spans SET cost_usd = ? WHERE id = ?');
  let updated = 0;
  for (const { turn_id: turnId } of turnRows) {
    const tRow = getTurnCost.get(turnId) as { cost_usd?: number } | undefined;
    const uRow = (!tRow || Number(tRow.cost_usd ?? 0) <= 0) ? (getUsageCost.get(`use-${turnId}`) as { cost_usd?: number } | undefined) : undefined;
    const totalCost = Number(tRow?.cost_usd ?? 0) > 0 ? Number(tRow!.cost_usd) : Number(uRow?.cost_usd ?? 0);
    if (totalCost <= 0) continue;
    const spans = getSpans.all(turnId) as Array<{ id: string; start_line: number; end_line: number }>;
    if (spans.length === 0) continue;
    const counts = spans.map((s) => Math.max(1, Number(s.end_line) - Number(s.start_line) + 1));
    const totalLines = counts.reduce((a, n) => a + n, 0);
    for (let i = 0; i < spans.length; i++) {
      const share = Math.round(totalCost * (counts[i]! / totalLines) * 1e10) / 1e10;
      updated += Number(updSpan.run(share, spans[i]!.id).changes);
    }
  }
  return updated;
}

/** Backfills historical $0.00 non-free cloud ledger rows and provenance span costs on workspace startup/rebind (best-effort). */
export function backfillNonFreeCloudUsage(
  rt: { hasWorkspace: boolean; db: { raw: DatabaseSync } },
  globalRegistry: { settings: { getGlobalSettings(): { customPricingCatalog?: Record<string, ModelPricing> } }; vault: { keysRepo: { listKeys(): ApiKeyRecord[] } }; rawDb: DatabaseSync },
): number {
  const customCatalog = globalRegistry.settings.getGlobalSettings().customPricingCatalog, keys = globalRegistry.vault.keysRepo.listKeys();
  let updated = rt.hasWorkspace ? recomputeWorkspaceUsageCosts({ db: rt.db.raw, customCatalog, keys }) : 0;
  if (rt.hasWorkspace) updated += backfillProvenanceSpanCosts(rt.db.raw);
  return updated + recomputeQuickChatUsageCosts({ db: globalRegistry.rawDb, customCatalog, keys });
}
