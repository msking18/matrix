/**
 * @fileoverview API key quota evaluator and circuit-breaker policy engine for Matrix metering.
 * Evaluates local USD/token budgets, remote OpenRouter credit balances, and runway projections.
 */

import type { ApiKeyRecord, QuotaStatusReport } from '../../shared-types/src/index.ts';

/** Aggregated spend and token consumption snapshot for an API key. */
export interface UsagePeriodSnapshot {
  /** Total USD spent during the current UTC day. */
  dailySpendUsd: number;
  /** Total USD spent during the current UTC month. */
  monthlySpendUsd: number;
  /** Total tokens consumed during the current UTC day. */
  dailyTokens: number;
  /** Total tokens consumed during the current UTC month. */
  monthlyTokens: number;
  /** Rolling 7-day average daily spend in USD used for runway estimation. */
  rolling7DayDailyAvgUsd: number;
}

/** Rounds a utilization ratio to 10 decimal places to avoid IEEE-754 threshold drift. */
function roundRatio(v: number): number {
  return Math.round(v * 1e10) / 1e10;
}

/** Computes a utilization ratio for a single configured cap. */
function computeCapRatio(used: number, limit: number): number {
  if (limit <= 0) {
    return used > 0 ? 1 : 1;
  }
  return roundRatio(Math.max(0, used) / limit);
}

/** Evaluates configured local and remote quota ratios and returns labels of breached caps. */
function collectUtilizations(
  keyRecord: ApiKeyRecord,
  period: UsagePeriodSnapshot,
): { maxRatio: number; breachedCaps: string[]; remoteExhausted: boolean } {
  const ratios: Array<{ label: string; ratio: number }> = [];

  if (!keyRecord.isFreeTier && keyRecord.dailyBudgetUsd != null) {
    ratios.push({
      label: 'daily USD budget',
      ratio: computeCapRatio(period.dailySpendUsd, keyRecord.dailyBudgetUsd),
    });
  }
  if (!keyRecord.isFreeTier && keyRecord.monthlyBudgetUsd != null) {
    ratios.push({
      label: 'monthly USD budget',
      ratio: computeCapRatio(period.monthlySpendUsd, keyRecord.monthlyBudgetUsd),
    });
  }
  if (keyRecord.dailyTokenLimit != null) {
    ratios.push({
      label: 'daily token limit',
      ratio: computeCapRatio(period.dailyTokens, keyRecord.dailyTokenLimit),
    });
  }
  if (keyRecord.monthlyTokenLimit != null) {
    ratios.push({
      label: 'monthly token limit',
      ratio: computeCapRatio(period.monthlyTokens, keyRecord.monthlyTokenLimit),
    });
  }

  const remoteExhausted =
    keyRecord.remoteCreditRemainingUsd != null && keyRecord.remoteCreditRemainingUsd <= 0;

  if (keyRecord.remoteCreditLimitUsd != null && keyRecord.remoteCreditRemainingUsd != null) {
    const usedRemote = Math.max(
      0,
      keyRecord.remoteCreditLimitUsd - keyRecord.remoteCreditRemainingUsd,
    );
    const rawRatio =
      keyRecord.remoteCreditLimitUsd > 0
        ? roundRatio(usedRemote / keyRecord.remoteCreditLimitUsd)
        : remoteExhausted
          ? 1
          : 0;
    ratios.push({
      label: 'remote credit balance',
      ratio: remoteExhausted ? Math.max(1, rawRatio) : rawRatio,
    });
  }

  const maxRatio = ratios.reduce((max, item) => Math.max(max, item.ratio), remoteExhausted ? 1 : 0);
  const breachedCaps = ratios.filter((item) => item.ratio >= 1.0).map((item) => item.label);
  if (remoteExhausted && !breachedCaps.includes('remote credit balance')) {
    breachedCaps.push('remote credit balance');
  }

  return { maxRatio, breachedCaps, remoteExhausted };
}

/** Builds a human-readable explanation when a key is blocked or approaches quota limits. */
function buildQuotaReason(
  keyRecord: ApiKeyRecord,
  hardLimitReached: boolean,
  softAlertTriggered: boolean,
  maxUtilizationPct: number,
  breachedCaps: string[],
): string | undefined {
  if (keyRecord.status !== 'ACTIVE') {
    return `API key "${keyRecord.label}" is blocked because its status is ${keyRecord.status}.`;
  }
  if (hardLimitReached) {
    const caps = breachedCaps.length > 0 ? breachedCaps.join(', ') : 'configured quota';
    return keyRecord.hardStopOnLimit
      ? `Hard quota limit reached for ${caps}; dispatch blocked.`
      : `Hard quota limit reached for ${caps}; proceeding with warning (hardStopOnLimit=false).`;
  }
  if (softAlertTriggered) {
    const utilPct = (maxUtilizationPct * 100).toFixed(1);
    const thresholdPct = (keyRecord.alertThresholdPct * 100).toFixed(0);
    return `Soft quota alert: utilization reached ${utilPct}% (threshold ${thresholdPct}%).`;
  }
  return undefined;
}

/**
 * Evaluates whether an API key may dispatch a new LLM turn against its quota policy and period usage.
 *
 * @param keyRecord - Stored API key metadata and quota policy.
 * @param period - Current daily, monthly, and rolling 7-day usage totals for the key.
 * @returns Structured `QuotaStatusReport` indicating allowance, alerts, utilization, and runway.
 */
export function evaluateKeyQuota(
  keyRecord: ApiKeyRecord,
  period: UsagePeriodSnapshot,
): QuotaStatusReport {
  const { maxRatio, breachedCaps, remoteExhausted } = collectUtilizations(keyRecord, period);

  const hardLimitReached =
    maxRatio >= 1.0 || remoteExhausted || keyRecord.status === 'QUOTA_EXHAUSTED';
  const softAlertTriggered = maxRatio >= keyRecord.alertThresholdPct || hardLimitReached;
  const allowed =
    keyRecord.status === 'ACTIVE' && !(hardLimitReached && keyRecord.hardStopOnLimit);

  const projectedRunwayDays =
    !keyRecord.isFreeTier &&
    keyRecord.monthlyBudgetUsd != null &&
    keyRecord.monthlyBudgetUsd > 0 &&
    period.rolling7DayDailyAvgUsd > 0
      ? Math.max(0, keyRecord.monthlyBudgetUsd - period.monthlySpendUsd) /
        period.rolling7DayDailyAvgUsd
      : null;

  const reason = buildQuotaReason(
    keyRecord,
    hardLimitReached,
    softAlertTriggered,
    maxRatio,
    breachedCaps,
  );

  return {
    apiKeyId: keyRecord.id,
    allowed,
    softAlertTriggered,
    hardLimitReached,
    ...(reason !== undefined ? { reason } : {}),
    maxUtilizationPct: maxRatio,
    projectedRunwayDays,
  };
}
