/**
 * @fileoverview Wires live `getUsageAndBudget`, `getBudgetCeiling`, and `setDelegationBudget`
 * hooks onto `ToolExecContext` for `AgentTurnRunner` (MX-132).
 */
import { evaluateKeyQuota } from '../../../../../../packages/metering/src/index.ts';
import type { MatrixSettings } from '../../registry/matrix-settings.helper.ts';
import type { GlobalRegistryService } from '../../registry/global-registry-service.ts';
import type { SubAgentManager } from '../../subagents/subagent-manager.ts';
import type { SwarmOrchestrator } from '../../swarm/swarm-orchestrator.ts';
import { computeTurnUsageSummary, type TurnUsageAccumulator } from './turn-usage-recorder.ts';
import {
  clampDelegationBudget,
  resolveUserBudgetCeiling,
  type SetDelegationBudgetInput,
  type SetDelegationBudgetResult,
  type UsageAndBudgetSnapshot,
  type UserBudgetCeiling,
} from './budget-telemetry.helper.ts';
import type { ProviderId } from '../../../../../../packages/shared-types/src/index.ts';
import type { UsageLedgerRepository } from '../../../../../../packages/storage/src/index.ts';

export interface BudgetWiringDeps {
  mode: 'project' | 'quick_chat';
  provider: ProviderId;
  modelId: string;
  apiKeyId: string | null;
  isFreeTier?: boolean;
  nodeId?: string;
  conversationId?: string;
  projectId?: string;
  usageAcc: TurnUsageAccumulator;
  getStep: () => number;
  maxSteps: number;
  effectiveContextTokens: number;
  settings?: MatrixSettings | null;
  usageRepo?: UsageLedgerRepository;
  globalRegistry: GlobalRegistryService;
  subagentManager?: SubAgentManager;
  swarmOrchestrator?: SwarmOrchestrator;
}

/** Creates live read/clamp/set budget hooks bound to the active turn and user ceilings. */
export function buildTurnBudgetHooks(deps: BudgetWiringDeps): {
  getBudgetCeiling: () => UserBudgetCeiling;
  getUsageAndBudget: () => UsageAndBudgetSnapshot;
  setDelegationBudget: (input: SetDelegationBudgetInput) => SetDelegationBudgetResult;
} {
  const getBudgetCeiling = (): UserBudgetCeiling => {
    const now = new Date();
    const dateDay = now.toISOString().slice(0, 10);
    const dateMonth = dateDay.slice(0, 7);
    const key = deps.apiKeyId ? deps.globalRegistry.vault.keysRepo.getKeyById(deps.apiKeyId) : null;
    const keyTotals = key && deps.usageRepo ? deps.usageRepo.getKeyPeriodTotals(key.id, dateDay, dateMonth) : null;
    const keyQuota = key && keyTotals ? evaluateKeyQuota(key, keyTotals) : null;
    const todaySpendUsd = keyTotals?.dailySpendUsd ?? 0;
    const monthSpendUsd = keyTotals?.monthlySpendUsd ?? 0;
    return resolveUserBudgetCeiling({
      dailyBudgetUsd: deps.settings?.dailyBudgetUsd,
      monthlyBudgetUsd: deps.settings?.monthlyBudgetUsd,
      todaySpendUsd,
      monthSpendUsd,
      budgetWarningPct: deps.settings?.budgetWarningPct,
      maxSubAgentSteps: deps.settings?.orchestration?.maxSubAgentSteps,
      defaultSwarmBudgetTokens: deps.settings?.orchestration?.defaultSwarmBudgetTokens,
      keyQuota,
      keyDailyTokenLimit: key?.dailyTokenLimit,
      keyDailyTokensUsed: keyTotals?.dailyTokens,
      keyMonthlyTokenLimit: key?.monthlyTokenLimit,
      keyMonthlyTokensUsed: keyTotals?.monthlyTokens,
    });
  };

  const getUsageAndBudget = (): UsageAndBudgetSnapshot => {
    const summary = computeTurnUsageSummary(deps.usageAcc, {
      provider: deps.provider,
      apiKeyId: deps.apiKeyId,
      isFreeTier: deps.isFreeTier,
      customCatalog: deps.settings?.customPricingCatalog,
    });
    const ctxUsed = summary.lastStepPromptTokens;
    const ctxEff = Math.max(1, deps.effectiveContextTokens);
    const convTotals = deps.mode === 'project' && deps.usageRepo && deps.projectId
      ? deps.usageRepo.getProjectConversationTotals(deps.projectId, deps.nodeId)
      : null;
    const subAgents = (deps.subagentManager?.list(deps.nodeId) ?? []).map((r) => ({
      id: r.subagentId,
      role: r.role,
      status: r.status,
      totalTokens: r.totalTokens,
      costUsd: r.costUsd,
      budgetUsd: r.budgetUsd ?? null,
      budgetTokens: r.budgetTokens ?? null,
      maxSteps: r.maxSteps,
    }));
    const swarms = (deps.swarmOrchestrator?.listSwarms(deps.nodeId) ?? []).map((s) => ({
      id: s.session.id,
      status: s.session.status,
      totalTokens: s.session.tokensUsed ?? 0,
      costUsd: s.session.spentUsd ?? 0,
      budgetUsd: s.session.budgetUsd ?? null,
      budgetTokens: s.session.budgetTokens ?? null,
    }));
    return {
      turn: {
        step: deps.getStep(),
        maxSteps: deps.maxSteps,
        inputTokens: deps.usageAcc.inTok,
        outputTokens: deps.usageAcc.outTok,
        cachedReadTokens: deps.usageAcc.cRead,
        cachedWriteTokens: deps.usageAcc.cWrite,
        reasoningTokens: deps.usageAcc.rTok,
        totalTokens: summary.totalTokens,
        costUsd: summary.costUsd,
        resolvedModel: summary.resolvedModel,
        contextUsedTokens: ctxUsed,
        effectiveContextTokens: ctxEff,
        contextUtilizationPct: Math.round((ctxUsed / ctxEff) * 1000) / 10,
      },
      scope: {
        mode: deps.mode,
        ...(deps.nodeId ? { nodeId: deps.nodeId } : {}),
        ...(deps.conversationId ? { conversationId: deps.conversationId } : {}),
        sessionTokens: convTotals?.totalTokens ?? summary.totalTokens,
        sessionCostUsd: convTotals?.totalSpendUsd ?? summary.costUsd,
      },
      userCeilings: getBudgetCeiling(),
      activeDelegations: { subAgents, swarms },
    };
  };

  const setDelegationBudget = (input: SetDelegationBudgetInput): SetDelegationBudgetResult => {
    const ceiling = getBudgetCeiling();
    const clamped = clampDelegationBudget(input, ceiling);
    if (clamped.exhausted) {
      return { ok: false, targetType: input.targetType, targetId: input.targetId, error: 'User budget ceiling is exhausted.', userCeiling: ceiling };
    }
    if (input.targetType === 'swarm') {
      if (!deps.swarmOrchestrator) return { ok: false, targetType: 'swarm', targetId: input.targetId, error: 'Swarm orchestrator unavailable.' };
      const res = deps.swarmOrchestrator.updateSwarmBudget(input.targetId, { budgetUsd: clamped.applied.budgetUsd, budgetTokens: clamped.applied.budgetTokens });
      if (!res.ok) return { ok: false, targetType: 'swarm', targetId: input.targetId, error: `Swarm "${input.targetId}" not found.` };
      return { ok: true, targetType: 'swarm', targetId: input.targetId, applied: { budgetUsd: clamped.applied.budgetUsd, budgetTokens: clamped.applied.budgetTokens }, clamped: clamped.clamped, reasons: clamped.reasons, userCeiling: ceiling };
    }
    if (!deps.subagentManager) return { ok: false, targetType: 'subagent', targetId: input.targetId, error: 'Sub-agent manager unavailable.' };
    const res = deps.subagentManager.updateBudget(input.targetId, clamped.applied);
    if (!res.ok) return { ok: false, targetType: 'subagent', targetId: input.targetId, error: `Active sub-agent "${input.targetId}" not found.` };
    return { ok: true, targetType: 'subagent', targetId: input.targetId, applied: clamped.applied, clamped: clamped.clamped, reasons: clamped.reasons, userCeiling: ceiling };
  };

  return { getBudgetCeiling, getUsageAndBudget, setDelegationBudget };
}
