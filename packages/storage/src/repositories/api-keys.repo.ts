/**
 * @fileoverview Repository for encrypted API key vault metadata, remote quota sync state,
 * and per-key/local discovered model capabilities.
 */

import type {
  ApiKeyRecord,
  ApiKeyStatus,
  ProviderId,
} from '../../../shared-types/src/index.ts';
import type { MatrixDatabase } from '../connection.ts';
import {
  bulkSetModelVisibilityRecords,
  listDiscoveredModelRecords,
  pruneDiscoveredModelsForKeyRecord,
  setModelPreferencesRecord,
  upsertDiscoveredModelRecord,
  type DiscoveredModelFilter,
  type DiscoveredModelWithPrefs,
  type ModelPreferenceUpdate,
  type ModelThinkingPreference,
} from './api-keys-models.helper.ts';

export type {
  DiscoveredModelFilter,
  DiscoveredModelWithPrefs,
  ModelPreferenceUpdate,
  ModelThinkingPreference,
};

/** Remote credit/usage telemetry fields synced from external providers (e.g., OpenRouter). */
export interface RemoteKeySyncUpdate {
  remoteCreditLimitUsd?: number | null;
  remoteCreditRemainingUsd?: number | null;
  remoteUsageUsd?: number | null;
  lastRemoteSyncAt: string;
}

type SqlRow = Record<string, unknown>;

function mapKeyRow(row: SqlRow): ApiKeyRecord {
  const rawBlob = row.encrypted_key;
  return {
    id: String(row.id),
    provider: row.provider as ProviderId,
    label: String(row.label),
    encryptedKey: rawBlob instanceof Uint8Array ? new Uint8Array(rawBlob) : new Uint8Array(),
    keyHint: String(row.key_hint),
    dailyBudgetUsd: (row.daily_budget_usd as number | null) ?? null,
    monthlyBudgetUsd: (row.monthly_budget_usd as number | null) ?? null,
    remoteCreditLimitUsd: (row.remote_credit_limit_usd as number | null) ?? null,
    remoteCreditRemainingUsd: (row.remote_credit_remaining_usd as number | null) ?? null,
    remoteUsageUsd: (row.remote_usage_usd as number | null) ?? null,
    lastRemoteSyncAt: (row.last_remote_sync_at as string | null) ?? null,
    dailyTokenLimit: (row.daily_token_limit as number | null) ?? null,
    monthlyTokenLimit: (row.monthly_token_limit as number | null) ?? null,
    alertThresholdPct: Number(row.alert_threshold_pct),
    hardStopOnLimit: Boolean(row.hard_stop_on_limit),
    status: row.status as ApiKeyStatus,
    isFreeTier: Boolean(row.is_free_tier),
    createdAt: String(row.created_at),
  };
}

/**
 * Persistence repository for `api_keys` and `discovered_models` tables.
 */
export class ApiKeysRepository {
  readonly #db: MatrixDatabase;

  /** @param db Connected `MatrixDatabase` instance. */
  constructor(db: MatrixDatabase) {
    this.#db = db;
  }

  /** Inserts or updates an encrypted API key record and its quota policy. */
  upsertKey(record: ApiKeyRecord): void {
    this.#db.raw.prepare(`
      INSERT INTO api_keys (
        id, provider, label, encrypted_key, key_hint, daily_budget_usd, monthly_budget_usd,
        remote_credit_limit_usd, remote_credit_remaining_usd, remote_usage_usd, last_remote_sync_at,
        daily_token_limit, monthly_token_limit, alert_threshold_pct, hard_stop_on_limit, status, is_free_tier, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        provider = excluded.provider, label = excluded.label, encrypted_key = excluded.encrypted_key,
        key_hint = excluded.key_hint, daily_budget_usd = excluded.daily_budget_usd,
        monthly_budget_usd = excluded.monthly_budget_usd, remote_credit_limit_usd = excluded.remote_credit_limit_usd,
        remote_credit_remaining_usd = excluded.remote_credit_remaining_usd, remote_usage_usd = excluded.remote_usage_usd,
        last_remote_sync_at = excluded.last_remote_sync_at, daily_token_limit = excluded.daily_token_limit,
        monthly_token_limit = excluded.monthly_token_limit, alert_threshold_pct = excluded.alert_threshold_pct,
        hard_stop_on_limit = excluded.hard_stop_on_limit, status = excluded.status, is_free_tier = excluded.is_free_tier
    `).run(
      record.id, record.provider, record.label, record.encryptedKey, record.keyHint,
      record.dailyBudgetUsd ?? null, record.monthlyBudgetUsd ?? null,
      record.remoteCreditLimitUsd ?? null, record.remoteCreditRemainingUsd ?? null,
      record.remoteUsageUsd ?? null, record.lastRemoteSyncAt ?? null,
      record.dailyTokenLimit ?? null, record.monthlyTokenLimit ?? null,
      record.alertThresholdPct, record.hardStopOnLimit ? 1 : 0, record.status,
      record.isFreeTier ? 1 : 0, record.createdAt
    );
  }

  /** Fetches a single API key record by ID, or `null` if absent. */
  getKeyById(id: string): ApiKeyRecord | null {
    const row = this.#db.raw.prepare('SELECT * FROM api_keys WHERE id = ?').get(id) as SqlRow | undefined;
    return row ? mapKeyRow(row) : null;
  }

  /** Lists all stored API key records ordered by creation timestamp. */
  listKeys(): ApiKeyRecord[] {
    const rows = this.#db.raw.prepare('SELECT * FROM api_keys ORDER BY created_at ASC, id ASC').all() as SqlRow[];
    return rows.map(mapKeyRow);
  }

  /** Updates the circuit-breaker status of an API key. */
  updateKeyStatus(id: string, status: ApiKeyStatus): void {
    this.#db.raw.prepare('UPDATE api_keys SET status = ? WHERE id = ?').run(status, id);
  }

  /** Updates remote credit/usage telemetry fields synced from an upstream provider. */
  updateRemoteSync(id: string, sync: RemoteKeySyncUpdate): void {
    const sets: string[] = ['last_remote_sync_at = ?'];
    const params: Array<string | number | null> = [sync.lastRemoteSyncAt];
    const fields: Array<[keyof RemoteKeySyncUpdate, string]> = [
      ['remoteCreditLimitUsd', 'remote_credit_limit_usd'],
      ['remoteCreditRemainingUsd', 'remote_credit_remaining_usd'],
      ['remoteUsageUsd', 'remote_usage_usd'],
    ];
    for (const [prop, col] of fields) {
      if (sync[prop] !== undefined) {
        sets.push(`${col} = ?`);
        params.push(sync[prop] as number | null);
      }
    }
    params.push(id);
    this.#db.raw.prepare(`UPDATE api_keys SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  }

  /** Inserts or updates a dynamically discovered cloud or local model capability record. */
  upsertDiscoveredModel(model: DiscoveredModelWithPrefs): void {
    upsertDiscoveredModelRecord(this.#db, model);
  }

  /** Lists discovered models optionally filtered by `apiKeyId` (including `null`) and/or `provider`. */
  listDiscoveredModels(filter?: DiscoveredModelFilter): DiscoveredModelWithPrefs[] {
    return listDiscoveredModelRecords(this.#db, filter);
  }

  /** Lists discovered models associated with a specific API key ID. */
  listDiscoveredModelsByKey(apiKeyId: string): DiscoveredModelWithPrefs[] {
    return listDiscoveredModelRecords(this.#db, { apiKeyId });
  }

  /** Updates visibility and/or default thinking preference for a discovered model record. */
  setModelPreferences(modelRecordId: string, prefs: ModelPreferenceUpdate): boolean {
    return setModelPreferencesRecord(this.#db, modelRecordId, prefs);
  }

  /** Bulk-updates model visibility for all models belonging to `apiKeyId`. */
  bulkSetModelVisibility(apiKeyId: string, modeOrIds: 'all' | 'none' | string[]): number {
    return bulkSetModelVisibilityRecords(this.#db, apiKeyId, modeOrIds);
  }

  /** Removes stale discovered model rows for `apiKeyId` no longer present in `keepIds`. */
  pruneDiscoveredModelsForKey(apiKeyId: string, keepIds: string[]): number {
    return pruneDiscoveredModelsForKeyRecord(this.#db, apiKeyId, keepIds);
  }
}
