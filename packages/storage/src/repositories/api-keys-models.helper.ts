/**
 * @fileoverview Helper functions for `discovered_models` persistence, visibility
 * preferences, and per-model thinking level defaults.
 */

import type { DiscoveredModel, ProviderId } from '../../../shared-types/src/index.ts';
import type { MatrixDatabase } from '../connection.ts';

/** Per-model default thinking level preference. */
export type ModelThinkingPreference = 'auto' | 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** Discovered model record augmented with user visibility and thinking preferences. */
export type DiscoveredModelWithPrefs = DiscoveredModel & {
  isVisible?: boolean;
  defaultThinkingLevel?: ModelThinkingPreference;
};

/** Optional filter criteria when querying discovered models. */
export interface DiscoveredModelFilter {
  apiKeyId?: string | null;
  provider?: ProviderId;
}

/** Mutable user preference fields for a discovered model record. */
export interface ModelPreferenceUpdate {
  isVisible?: boolean;
  defaultThinkingLevel?: ModelThinkingPreference;
}

type SqlRow = Record<string, unknown>;

const VALID_THINKING_LEVELS = new Set<ModelThinkingPreference>(['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'max']);

function normalizeThinkingLevel(raw: unknown): ModelThinkingPreference {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return VALID_THINKING_LEVELS.has(value as ModelThinkingPreference)
    ? (value as ModelThinkingPreference)
    : 'auto';
}

/** Maps a SQLite `discovered_models` row into a `DiscoveredModelWithPrefs`. */
export function mapDiscoveredModelRow(row: SqlRow): DiscoveredModelWithPrefs {
  return {
    id: String(row.id),
    apiKeyId: (row.api_key_id as string | null) ?? null,
    provider: row.provider as ProviderId,
    modelId: String(row.model_id),
    displayName: String(row.display_name),
    contextWindow: Number(row.context_window),
    maxOutputTokens: (row.max_output_tokens as number | null) ?? undefined,
    supportsTools: Boolean(row.supports_tools),
    supportsThinking: Boolean(row.supports_thinking),
    supportsCaching: Boolean(row.supports_caching),
    supportsVision: Boolean(row.supports_vision),
    quantization: (row.quantization as string | null) ?? undefined,
    estimatedVramMb: (row.estimated_vram_mb as number | null) ?? undefined,
    isLoadedInVram: Boolean(row.is_loaded_in_vram),
    inputCostPer1mUsd: Number(row.input_cost_per_1m_usd),
    outputCostPer1mUsd: Number(row.output_cost_per_1m_usd),
    cachedReadCostPer1mUsd: Number(row.cached_read_cost_per_1m_usd),
    upstreamEndpointsJson: (row.upstream_endpoints_json as string | null) ?? undefined,
    isVisible: Number(row.is_visible ?? 1) !== 0,
    defaultThinkingLevel: normalizeThinkingLevel(row.default_thinking_level),
    lastDiscoveredAt: String(row.last_discovered_at),
  };
}

/**
 * Inserts or updates a discovered model while preserving existing `is_visible`
 * and `default_thinking_level` user preferences on conflict.
 */
export function upsertDiscoveredModelRecord(db: MatrixDatabase, model: DiscoveredModelWithPrefs): void {
  db.raw.prepare(`
    INSERT INTO discovered_models (
      id, api_key_id, provider, model_id, display_name, context_window, max_output_tokens,
      supports_tools, supports_thinking, supports_caching, supports_vision, quantization,
      estimated_vram_mb, is_loaded_in_vram, input_cost_per_1m_usd, output_cost_per_1m_usd,
      cached_read_cost_per_1m_usd, upstream_endpoints_json, is_visible, default_thinking_level,
      last_discovered_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      api_key_id = excluded.api_key_id, provider = excluded.provider, model_id = excluded.model_id,
      display_name = excluded.display_name, context_window = excluded.context_window,
      max_output_tokens = excluded.max_output_tokens, supports_tools = excluded.supports_tools,
      supports_thinking = excluded.supports_thinking, supports_caching = excluded.supports_caching,
      supports_vision = excluded.supports_vision, quantization = excluded.quantization,
      estimated_vram_mb = excluded.estimated_vram_mb, is_loaded_in_vram = excluded.is_loaded_in_vram,
      input_cost_per_1m_usd = excluded.input_cost_per_1m_usd, output_cost_per_1m_usd = excluded.output_cost_per_1m_usd,
      cached_read_cost_per_1m_usd = excluded.cached_read_cost_per_1m_usd,
      upstream_endpoints_json = excluded.upstream_endpoints_json, last_discovered_at = excluded.last_discovered_at
  `).run(
    model.id, model.apiKeyId, model.provider, model.modelId, model.displayName,
    model.contextWindow, model.maxOutputTokens ?? null,
    model.supportsTools ? 1 : 0, model.supportsThinking ? 1 : 0,
    model.supportsCaching ? 1 : 0, model.supportsVision ? 1 : 0,
    model.quantization ?? null, model.estimatedVramMb ?? null, model.isLoadedInVram ? 1 : 0,
    model.inputCostPer1mUsd, model.outputCostPer1mUsd, model.cachedReadCostPer1mUsd,
    model.upstreamEndpointsJson ?? null,
    model.isVisible === false ? 0 : 1,
    normalizeThinkingLevel(model.defaultThinkingLevel),
    model.lastDiscoveredAt,
  );
}

/** Lists discovered models optionally filtered by `apiKeyId` and/or `provider`. */
export function listDiscoveredModelRecords(
  db: MatrixDatabase,
  filter?: DiscoveredModelFilter,
): DiscoveredModelWithPrefs[] {
  const where: string[] = [];
  const params: string[] = [];
  if (filter?.apiKeyId === null) where.push('api_key_id IS NULL');
  else if (filter?.apiKeyId !== undefined) {
    where.push('api_key_id = ?');
    params.push(filter.apiKeyId);
  }
  if (filter?.provider !== undefined) {
    where.push('provider = ?');
    params.push(filter.provider);
  }
  const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const rows = db.raw.prepare(
    `SELECT * FROM discovered_models ${clause} ORDER BY provider ASC, model_id ASC`,
  ).all(...params) as SqlRow[];
  return rows.map(mapDiscoveredModelRow);
}

/** Updates visibility and/or default thinking preference for a single discovered model record. */
export function setModelPreferencesRecord(
  db: MatrixDatabase,
  modelRecordId: string,
  prefs: ModelPreferenceUpdate,
): boolean {
  const sets: string[] = [];
  const params: Array<string | number> = [];
  if (prefs.isVisible !== undefined) {
    sets.push('is_visible = ?');
    params.push(prefs.isVisible ? 1 : 0);
  }
  if (prefs.defaultThinkingLevel !== undefined) {
    sets.push('default_thinking_level = ?');
    params.push(normalizeThinkingLevel(prefs.defaultThinkingLevel));
  }
  if (sets.length === 0) return false;
  params.push(modelRecordId);
  const res = db.raw.prepare(`UPDATE discovered_models SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  return Number(res.changes) > 0;
}

/** Bulk-updates `is_visible` for all discovered models belonging to `apiKeyId` inside a transaction. */
export function bulkSetModelVisibilityRecords(
  db: MatrixDatabase,
  apiKeyId: string,
  modeOrIds: 'all' | 'none' | string[],
): number {
  return db.transaction(() => {
    if (modeOrIds === 'all') {
      const res = db.raw.prepare('UPDATE discovered_models SET is_visible = 1 WHERE api_key_id = ?').run(apiKeyId);
      return Number(res.changes);
    }
    if (modeOrIds === 'none' || modeOrIds.length === 0) {
      const res = db.raw.prepare('UPDATE discovered_models SET is_visible = 0 WHERE api_key_id = ?').run(apiKeyId);
      return Number(res.changes);
    }
    const uniqueIds = [...new Set(modeOrIds)];
    const placeholders = uniqueIds.map(() => '?').join(', ');
    const res = db.raw.prepare(
      `UPDATE discovered_models SET is_visible = CASE WHEN id IN (${placeholders}) THEN 1 ELSE 0 END WHERE api_key_id = ?`,
    ).run(...uniqueIds, apiKeyId);
    return Number(res.changes);
  });
}

/** Deletes discovered model rows for `apiKeyId` whose IDs are no longer in `keepIds`. */
export function pruneDiscoveredModelsForKeyRecord(
  db: MatrixDatabase,
  apiKeyId: string,
  keepIds: string[],
): number {
  if (keepIds.length === 0) return 0;
  const keepSet = new Set(keepIds);
  return db.transaction(() => {
    const existing = db.raw.prepare(
      'SELECT id FROM discovered_models WHERE api_key_id = ?',
    ).all(apiKeyId) as Array<{ id: string }>;
    const toDelete = existing.map((r) => String(r.id)).filter((id) => !keepSet.has(id));
    if (toDelete.length === 0) return 0;
    const delStmt = db.raw.prepare('DELETE FROM discovered_models WHERE api_key_id = ? AND id = ?');
    for (const id of toDelete) delStmt.run(apiKeyId, id);
    return toDelete.length;
  });
}
