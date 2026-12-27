/**
 * @fileoverview Helper functions for workspace file line reading, vault key lifecycle
 * SQL mutations, and re-exported model discovery helpers (`apps/desktop`).
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { ApiKeysRepository, MatrixDatabase } from '../../../../../packages/storage/src/index.ts';
import { extractKeyHint, type VaultEnclave } from '../../../../../packages/security-vault/src/index.ts';
import type { ApiKeyRecord, ProvenanceSpanRecord } from '../../../../../packages/shared-types/src/index.ts';
import type { FinOpsTimeframe } from '../../ipc/ipc-contracts.ts';
import type { UpdateApiKeyInput } from '../../ipc/workbench-contracts.ts';
import { GlobalRegistryService } from '../registry/global-registry-service.ts';
import { resolveScopedReadPath } from './workspace-scope.helper.ts';
import type { WorkspaceFolderConfig } from './workspace-settings-store.ts';

export { discoverModelsForStoredKey, listAvailableModels, listKeyModels } from '../registry/model-discovery.helper.ts';

const MAX_BLAME_FILE_BYTES = 2 * 1024 * 1024;
const BINARY_PROBE_BYTES = 8 * 1024;
const DEFAULT_MAX_BLAME_LINES = 2000;

/** Optional window and folder-scope configuration for {@link readWorkspaceFileLines}. */
export interface ReadWorkspaceFileLinesOptions {
  startLine?: number;
  maxLines?: number;
  folders?: WorkspaceFolderConfig;
}

/** Result returned by {@link readWorkspaceFileLines} with binary/oversized and window metadata. */
export interface ReadWorkspaceFileLinesResult {
  lines: string[];
  resolvedTotalLines: number;
  totalLines: number;
  truncated: boolean;
  isBinary: boolean;
}

/** Opens the machine-wide `global.db` registry with test-isolation and read-only fallback. */
export function openGlobalRegistry(
  options: { globalDbPath?: string; masterPassphrase?: string; dbPath?: string; seedDemo?: boolean },
  workspaceDir: string | null,
): GlobalRegistryService {
  const explicit = options.globalDbPath?.trim() || process.env.MATRIX_GLOBAL_DB_PATH?.trim();
  const fallbackPath = workspaceDir ? join(workspaceDir, '.matrix', 'global.db') : ':memory:';
  if (!explicit && (options.masterPassphrase || options.dbPath || options.seedDemo)) {
    return new GlobalRegistryService({
      globalDbPath: options.dbPath === ':memory:' ? ':memory:' : fallbackPath,
      masterPassphrase: options.masterPassphrase,
    });
  }
  try {
    return new GlobalRegistryService({ globalDbPath: options.globalDbPath, masterPassphrase: options.masterPassphrase });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (!explicit && (code === 'EPERM' || code === 'EACCES' || code === 'EROFS')) {
      return new GlobalRegistryService({ globalDbPath: fallbackPath, masterPassphrase: options.masterPassphrase });
    }
    throw err;
  }
}

/** Computes an ISO-8601 lower bound for Quick Chat usage totals based on the active FinOps timeframe. */
export function resolveQuickChatSinceIso(dateDay: string, timeframe?: FinOpsTimeframe): string | undefined {
  if (!timeframe || timeframe === 'all') return undefined;
  if (timeframe === 'today') return dateDay ? `${dateDay}T00:00:00.000Z` : undefined;
  if (timeframe === 'live') return new Date(Date.now() - 86_400_000).toISOString();
  const dayEnd = dateDay ? Date.parse(`${dateDay}T23:59:59.999Z`) : NaN;
  return new Date((Number.isFinite(dayEnd) ? dayEnd : Date.now()) - (timeframe === '7d' ? 7 : 30) * 86_400_000).toISOString();
}

function synthesizeDemoSource(filePath: string, totalLines: number, spans: ProvenanceSpanRecord[]): string[] {
  const fileSpans = spans.filter((s) => s.filePath === filePath);
  const lines = Array.from({ length: totalLines }, (_, idx) => {
    const ln = idx + 1;
    const span = fileSpans.find((s) => ln >= s.startLine && ln <= s.endLine);
    if (!span) return '';
    const sym = span.astSymbolPath || 'anonymousBlock';
    if (ln === span.startLine) return `export function ${sym.replace(/[^a-zA-Z0-9_]/g, '_')}(ctx: TurnContext): Promise<Result> {`;
    if (ln === span.endLine) return `}`;
    if (ln === span.startLine + 1) return `  // Authored by ${span.modelId ?? 'llm'} (${span.provider ?? 'cloud'}) — cost $${span.costUsd.toFixed(4)}`;
    if (ln === span.startLine + 2) return `  const telemetry = recordSpan({ symbol: '${sym}', adrs: ${JSON.stringify(span.memoryNodeIds)} });`;
    return `  return applyVerifiedStep(ctx, telemetry, ${ln});`;
  });
  return lines;
}

function resolveReadableTarget(workspaceDir: string, filePath: string, folders?: WorkspaceFolderConfig): string | null {
  if (filePath.startsWith('@ext/') || (folders?.externalFolders?.length ?? 0) > 0) {
    try { return resolveScopedReadPath(workspaceDir, filePath, folders).abs; }
    catch { if (filePath.startsWith('@ext/')) return null; }
  }
  const absRoot = resolve(workspaceDir), absTarget = resolve(absRoot, filePath);
  const cmpRoot = process.platform === 'win32' ? absRoot.toLowerCase() : absRoot;
  const cmpTarget = process.platform === 'win32' ? absTarget.toLowerCase() : absTarget;
  const isInside = cmpTarget === cmpRoot || cmpTarget.startsWith(`${cmpRoot}${sep}`);
  return isInside && existsSync(absTarget) ? absTarget : null;
}

/** Reads real source lines inside `workspaceDir` (or `@ext/`), with binary/size guards and configurable windowing. */
export function readWorkspaceFileLines(
  workspaceDir: string, filePath: string, totalLines: number, spans: ProvenanceSpanRecord[],
  allowDemoSynthesis = false, options?: ReadWorkspaceFileLinesOptions,
): ReadWorkspaceFileLinesResult {
  const absTarget = resolveReadableTarget(workspaceDir, filePath, options?.folders);
  if (absTarget) {
    try {
      const st = statSync(absTarget);
      if (st.isFile()) {
        if (st.size > MAX_BLAME_FILE_BYTES) {
          return { lines: ['// Binary or oversized file — line blame unavailable'], resolvedTotalLines: 1, totalLines: 1, truncated: false, isBinary: true };
        }
        const buf = readFileSync(absTarget);
        if (buf.subarray(0, BINARY_PROBE_BYTES).includes(0)) {
          return { lines: ['// Binary or oversized file — line blame unavailable'], resolvedTotalLines: 1, totalLines: 1, truncated: false, isBinary: true };
        }
        const raw = buf.toString('utf8');
        const diskLines = raw.length === 0 ? [''] : raw.replace(/\r?\n$/, '').split(/\r?\n/);
        const startLine = Math.max(1, Math.floor(options?.startLine ?? 1));
        const maxLines = Math.max(1, Math.floor(options?.maxLines ?? DEFAULT_MAX_BLAME_LINES));
        const slice = diskLines.slice(startLine - 1, startLine - 1 + maxLines);
        const truncated = startLine - 1 + slice.length < diskLines.length;
        return { lines: slice, resolvedTotalLines: slice.length, totalLines: diskLines.length, truncated, isBinary: false };
      }
    } catch { /* Fall through below if file cannot be read. */ }
  }
  if (!allowDemoSynthesis) {
    const missing = [`// File not found on disk: ${filePath}`];
    return { lines: missing, resolvedTotalLines: missing.length, totalLines: missing.length, truncated: false, isBinary: false };
  }
  const lines = synthesizeDemoSource(filePath, totalLines, spans);
  return { lines, resolvedTotalLines: lines.length, totalLines: lines.length, truncated: false, isBinary: false };
}

/** Updates key status/budgets/secret or revokes an API key safely inside SQLite. */
export function updateOrDeleteVaultKey(db: MatrixDatabase, keysRepo: ApiKeysRepository, action: 'update' | 'delete', input: UpdateApiKeyInput | { id: string }, enclave?: VaultEnclave): { id: string; status?: ApiKeyRecord['status']; updated?: boolean; deleted?: boolean; secretReplaced?: boolean } {
  const existing = keysRepo.getKeyById(input.id);
  if (!existing) throw new Error(`API key "${input.id}" not found`);
  if (action === 'delete') {
    let deleted = false;
    db.transaction(() => {
      db.raw.prepare('DELETE FROM discovered_models WHERE api_key_id = ?').run(input.id);
      deleted = Number(db.raw.prepare('DELETE FROM api_keys WHERE id = ?').run(input.id).changes ?? 0) > 0;
    });
    return { id: input.id, deleted };
  }
  const patch = input as UpdateApiKeyInput;
  if (patch.dailyBudgetUsd !== undefined && patch.dailyBudgetUsd !== null && (!Number.isFinite(patch.dailyBudgetUsd) || patch.dailyBudgetUsd < 0)) {
    throw new Error('Invalid dailyBudgetUsd: must be a non-negative number or null');
  }
  if (patch.monthlyBudgetUsd !== undefined && patch.monthlyBudgetUsd !== null && (!Number.isFinite(patch.monthlyBudgetUsd) || patch.monthlyBudgetUsd < 0)) {
    throw new Error('Invalid monthlyBudgetUsd: must be a non-negative number or null');
  }
  if (patch.alertThresholdPct !== undefined && (!Number.isFinite(patch.alertThresholdPct) || patch.alertThresholdPct <= 0 || patch.alertThresholdPct > 1)) {
    throw new Error('alertThresholdPct must be between 0 and 1');
  }
  const nextLabel = patch.label !== undefined ? (patch.label.trim() || existing.label) : existing.label;
  const nextDaily = patch.dailyBudgetUsd !== undefined ? patch.dailyBudgetUsd : (existing.dailyBudgetUsd ?? null);
  const nextMonthly = patch.monthlyBudgetUsd !== undefined ? patch.monthlyBudgetUsd : (existing.monthlyBudgetUsd ?? null);
  const nextThreshold = patch.alertThresholdPct !== undefined ? patch.alertThresholdPct : existing.alertThresholdPct;
  const nextHardStop = patch.hardStopOnLimit !== undefined ? (patch.hardStopOnLimit ? 1 : 0) : (existing.hardStopOnLimit ? 1 : 0);
  const nextFreeTier = patch.isFreeTier !== undefined ? (patch.isFreeTier ? 1 : 0) : (existing.isFreeTier ? 1 : 0);
  const nextRawKey = typeof patch.plaintextKey === 'string' ? patch.plaintextKey.trim() : '';
  const shouldUnblock = existing.status === 'QUOTA_EXHAUSTED' && patch.status === undefined
    && (patch.dailyBudgetUsd !== undefined || patch.monthlyBudgetUsd !== undefined || patch.hardStopOnLimit === false || patch.isFreeTier === true);
  const shouldReactivate = Boolean(nextRawKey) && existing.status === 'AUTH_FAILED' && patch.status === undefined;
  const nextStatus = patch.status ?? (shouldReactivate || shouldUnblock ? 'ACTIVE' : existing.status);
  if (nextRawKey) {
    if (!enclave) throw new Error('Vault enclave required to replace an API key secret');
    const encryptedKey = enclave.encryptSecret(nextRawKey);
    const keyHint = extractKeyHint(nextRawKey);
    db.raw.prepare('UPDATE api_keys SET label = ?, status = ?, daily_budget_usd = ?, monthly_budget_usd = ?, alert_threshold_pct = ?, hard_stop_on_limit = ?, is_free_tier = ?, encrypted_key = ?, key_hint = ? WHERE id = ?')
      .run(nextLabel, nextStatus, nextDaily, nextMonthly, nextThreshold, nextHardStop, nextFreeTier, encryptedKey, keyHint, input.id);
    return { id: input.id, status: nextStatus, updated: true, secretReplaced: true };
  }
  db.raw.prepare('UPDATE api_keys SET label = ?, status = ?, daily_budget_usd = ?, monthly_budget_usd = ?, alert_threshold_pct = ?, hard_stop_on_limit = ?, is_free_tier = ? WHERE id = ?')
    .run(nextLabel, nextStatus, nextDaily, nextMonthly, nextThreshold, nextHardStop, nextFreeTier, input.id);
  return { id: input.id, status: nextStatus, updated: true };
}
