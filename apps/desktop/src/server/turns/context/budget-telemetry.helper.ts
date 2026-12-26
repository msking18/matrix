/**
 * @fileoverview Live agent usage/budget snapshot builder, user ceiling resolver,
 * and strict sub-budget clamping for bounded sub-agent and swarm delegation (MX-132).
 */
import type { QuotaStatusReport } from '../../../../../../packages/shared-types/src/index.ts';

/** User-enforced effective budget ceiling computed from settings, spend, and active API key quotas. */
export interface UserBudgetCeiling {
  dailyBudgetUsd: number;
  todaySpendUsd: number;
  remainingDailyUsd: number;
  monthlyBudgetUsd: number;
  monthSpendUsd: number;
  remainingMonthlyUsd: number;
  keyDailyTokenLimit?: number | null;
  remainingKeyDailyTokens?: number | null;
  keyMonthlyTokenLimit?: number | null;
  remainingKeyMonthlyTokens?: number | null;
  maxSubAgentSteps: number;
  defaultSwarmBudgetTokens?: number | null;
  warningPct: number;
  quotaStatus: QuotaStatusReport['status'] | 'OK';
  maxRemainingUsd: number;
  maxRemainingTokens: number | null;
}

/** Snapshot returned by the read-only `get_usage_and_budget` agent tool. */
export interface UsageAndBudgetSnapshot {
  turn: {
    step: number;
    maxSteps: number;
    inputTokens: number;
    outputTokens: number;
    cachedReadTokens: number;
    cachedWriteTokens: number;
    reasoningTokens: number;
    totalTokens: number;
    costUsd: number;
    resolvedModel: string;
    contextUsedTokens: number;
    effectiveContextTokens: number;
    contextUtilizationPct: number;
  };
  scope: {
    mode: 'project' | 'quick_chat';
    nodeId?: string;
    conversationId?: string;
    sessionTokens: number;
    sessionCostUsd: number;
  };
  userCeilings: UserBudgetCeiling;
  activeDelegations?: {
    subAgents: Array<{
      id: string;
      role: string;
      status: string;
      totalTokens: number;
      costUsd: number;
      budgetUsd?: number | null;
      budgetTokens?: number | null;
      maxSteps?: number;
    }>;
    swarms: Array<{
      id: string;
      status: string;
      totalTokens: number;
      costUsd: number;
      budgetUsd?: number | null;
      budgetTokens?: number | null;
    }>;
  };
}

/** Requested sub-budget for a child sub-agent or swarm delegation. */
export interface DelegationBudgetRequest {
  budgetUsd?: number | null;
  budgetTokens?: number | null;
  maxSteps?: number | null;
}

/** Result of clamping a requested delegation budget against the user's effective ceiling. */
export interface ClampedDelegationBudget {
  applied: {
    budgetUsd: number | null;
    budgetTokens: number | null;
    maxSteps: number;
  };
  clamped: boolean;
  reasons: string[];
  exhausted: boolean;
}

/** Input payload for the `set_subagent_budget` tool. */
export interface SetDelegationBudgetInput {
  targetType: 'subagent' | 'swarm';
  targetId: string;
  budgetUsd?: number | null;
  budgetTokens?: number | null;
  maxSteps?: number | null;
}

/** Result returned by `setDelegationBudget`. */
export interface SetDelegationBudgetResult {
  ok: boolean;
  targetType: 'subagent' | 'swarm';
  targetId: string;
  applied?: { budgetUsd: number | null; budgetTokens: number | null; maxSteps?: number };
  clamped?: boolean;
  reasons?: string[];
  userCeiling?: { maxRemainingUsd: number; maxRemainingTokens: number | null; maxSubAgentSteps: number };
  error?: string;
}

const round6 = (v: number): number => Math.round(Math.max(0, v) * 1e6) / 1e6;

/** Resolves the strict effective user budget ceiling from settings, ledger totals, and key quota. */
export function resolveUserBudgetCeiling(input: {
  dailyBudgetUsd?: number | null;
  monthlyBudgetUsd?: number | null;
  todaySpendUsd?: number;
  monthSpendUsd?: number;
  budgetWarningPct?: number;
  maxSubAgentSteps?: number;
  defaultSwarmBudgetTokens?: number | null;
  keyQuota?: QuotaStatusReport | null;
  keyDailyTokenLimit?: number | null;
  keyDailyTokensUsed?: number;
  keyMonthlyTokenLimit?: number | null;
  keyMonthlyTokensUsed?: number;
}): UserBudgetCeiling {
  const dailyBudgetUsd = Math.max(0, Number(input.dailyBudgetUsd ?? 10));
  const monthlyBudgetUsd = Math.max(0, Number(input.monthlyBudgetUsd ?? 100));
  const todaySpendUsd = Math.max(0, Number(input.todaySpendUsd ?? 0));
  const monthSpendUsd = Math.max(0, Number(input.monthSpendUsd ?? 0));
  const remainingDailyUsd = round6(Math.max(0, dailyBudgetUsd - todaySpendUsd));
  const remainingMonthlyUsd = round6(Math.max(0, monthlyBudgetUsd - monthSpendUsd));

  const usdCaps: number[] = [remainingDailyUsd, remainingMonthlyUsd];
  if (input.keyQuota?.dailyRemainingUsd != null) usdCaps.push(Math.max(0, input.keyQuota.dailyRemainingUsd));
  if (input.keyQuota?.monthlyRemainingUsd != null) usdCaps.push(Math.max(0, input.keyQuota.monthlyRemainingUsd));
  const maxRemainingUsd = round6(Math.min(...usdCaps));

  const remainingKeyDailyTokens = input.keyDailyTokenLimit != null && input.keyDailyTokenLimit > 0
    ? Math.max(0, Math.floor(input.keyDailyTokenLimit - (input.keyDailyTokensUsed ?? 0)))
    : null;
  const remainingKeyMonthlyTokens = input.keyMonthlyTokenLimit != null && input.keyMonthlyTokenLimit > 0
    ? Math.max(0, Math.floor(input.keyMonthlyTokenLimit - (input.keyMonthlyTokensUsed ?? 0)))
    : null;
  const defaultSwarmBudgetTokens = input.defaultSwarmBudgetTokens != null && input.defaultSwarmBudgetTokens > 0
    ? Math.floor(input.defaultSwarmBudgetTokens)
    : null;

  const tokenCaps: number[] = [];
  if (remainingKeyDailyTokens !== null) tokenCaps.push(remainingKeyDailyTokens);
  if (remainingKeyMonthlyTokens !== null) tokenCaps.push(remainingKeyMonthlyTokens);
  if (defaultSwarmBudgetTokens !== null) tokenCaps.push(defaultSwarmBudgetTokens);
  const maxRemainingTokens = tokenCaps.length > 0 ? Math.min(...tokenCaps) : null;

  const maxSubAgentSteps = Math.max(1, Math.min(250, Math.floor(Number(input.maxSubAgentSteps ?? 50))));
  const warningPct = Math.max(1, Math.min(100, Number(input.budgetWarningPct ?? 80)));

  return {
    dailyBudgetUsd,
    todaySpendUsd: round6(todaySpendUsd),
    remainingDailyUsd,
    monthlyBudgetUsd,
    monthSpendUsd: round6(monthSpendUsd),
    remainingMonthlyUsd,
    keyDailyTokenLimit: input.keyDailyTokenLimit ?? null,
    remainingKeyDailyTokens,
    keyMonthlyTokenLimit: input.keyMonthlyTokenLimit ?? null,
    remainingKeyMonthlyTokens,
    maxSubAgentSteps,
    defaultSwarmBudgetTokens,
    warningPct,
    quotaStatus: input.keyQuota?.status ?? 'OK',
    maxRemainingUsd,
    maxRemainingTokens,
  };
}

/**
 * Strictly clamps requested sub-agent/swarm budgets so an agent can never exceed
 * the user's remaining spend, token, or step ceiling.
 */
export function clampDelegationBudget(
  requested: DelegationBudgetRequest,
  ceiling: Pick<UserBudgetCeiling, 'maxRemainingUsd' | 'maxRemainingTokens' | 'maxSubAgentSteps'>,
): ClampedDelegationBudget {
  const reasons: string[] = [];
  let clamped = false;
  const exhausted = ceiling.maxRemainingUsd <= 0 || (ceiling.maxRemainingTokens !== null && ceiling.maxRemainingTokens <= 0);

  let budgetUsd: number | null = null;
  if (requested.budgetUsd !== undefined && requested.budgetUsd !== null) {
    const req = Math.max(0, Number(requested.budgetUsd));
    if (!Number.isFinite(req)) {
      budgetUsd = ceiling.maxRemainingUsd;
      clamped = true;
      reasons.push(`Invalid budgetUsd clamped to user ceiling $${ceiling.maxRemainingUsd}`);
    } else if (req > ceiling.maxRemainingUsd) {
      budgetUsd = ceiling.maxRemainingUsd;
      clamped = true;
      reasons.push(`budgetUsd ($${req}) clamped to remaining user ceiling ($${ceiling.maxRemainingUsd})`);
    } else {
      budgetUsd = round6(req);
    }
  } else if (ceiling.maxRemainingUsd > 0) {
    budgetUsd = ceiling.maxRemainingUsd;
  }

  let budgetTokens: number | null = null;
  if (requested.budgetTokens !== undefined && requested.budgetTokens !== null) {
    const req = Math.max(0, Math.floor(Number(requested.budgetTokens)));
    if (ceiling.maxRemainingTokens !== null && req > ceiling.maxRemainingTokens) {
      budgetTokens = ceiling.maxRemainingTokens;
      clamped = true;
      reasons.push(`budgetTokens (${req}) clamped to remaining user ceiling (${ceiling.maxRemainingTokens})`);
    } else {
      budgetTokens = Number.isFinite(req) ? req : ceiling.maxRemainingTokens;
    }
  } else if (ceiling.maxRemainingTokens !== null) {
    budgetTokens = ceiling.maxRemainingTokens;
  }

  let maxSteps = ceiling.maxSubAgentSteps;
  if (requested.maxSteps !== undefined && requested.maxSteps !== null) {
    const req = Math.max(1, Math.floor(Number(requested.maxSteps)));
    if (req > ceiling.maxSubAgentSteps) {
      maxSteps = ceiling.maxSubAgentSteps;
      clamped = true;
      reasons.push(`maxSteps (${req}) clamped to user ceiling (${ceiling.maxSubAgentSteps})`);
    } else {
      maxSteps = req;
    }
  }

  return { applied: { budgetUsd, budgetTokens, maxSteps }, clamped, reasons, exhausted };
}

/** Executes `get_usage_and_budget` or `set_subagent_budget` tool call, returning JSON output or `null`. */
export function executeBudgetTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: { getUsageAndBudget?: () => UsageAndBudgetSnapshot; setDelegationBudget?: (input: SetDelegationBudgetInput) => SetDelegationBudgetResult },
): string | null {
  if (toolName === 'get_usage_and_budget') {
    if (!ctx.getUsageAndBudget) return JSON.stringify({ ok: false, error: 'Usage & budget telemetry unavailable in this context.' });
    const snap = ctx.getUsageAndBudget();
    return JSON.stringify({ ok: true, ...(args.includeDelegations === false ? { ...snap, activeDelegations: undefined } : snap) });
  }
  if (toolName === 'set_subagent_budget') {
    if (!ctx.setDelegationBudget) return JSON.stringify({ ok: false, error: 'Sub-budget delegation control unavailable in this context.' });
    const targetId = String(args.targetId ?? '').trim();
    if (!targetId) return JSON.stringify({ ok: false, error: 'set_subagent_budget requires a non-empty targetId.' });
    return JSON.stringify(ctx.setDelegationBudget({
      targetType: args.targetType === 'swarm' ? 'swarm' : 'subagent',
      targetId,
      ...(typeof args.budgetUsd === 'number' ? { budgetUsd: args.budgetUsd } : {}),
      ...(typeof args.budgetTokens === 'number' ? { budgetTokens: args.budgetTokens } : {}),
      ...(typeof args.maxSteps === 'number' ? { maxSteps: args.maxSteps } : {}),
    }));
  }
  return null;
}
