/** @fileoverview Two-tier Orchestrator/Planner pass invoked before Active Chat execution when enabled. */
import type { ChatMessage, LLMProviderAdapter, ProviderId, ThinkingLevel } from '../../../../../packages/shared-types/src/index.ts';
import type { DlpSecretFirewall } from '../../../../../packages/security-vault/src/index.ts';
import type { ModelPricing } from '../../../../../packages/metering/src/index.ts';
import type { StartTurnInput, TurnStreamEventType } from '../../ipc/harness-contracts.ts';
import type { GlobalRegistryService } from '../registry/global-registry-service.ts';
import type { OrchestrationSettingsView } from '../subagents/subagent-runner.ts';
import type { ActiveWorkspaceRunnerView } from './agent-turn-runner.ts';
import type { TargetBinding } from './turn-finalizer.helper.ts';
import { addUsageSample, computeTurnUsageSummary, createUsageAccumulator, hasRecordedUsage, recordTurnUsageLedger } from './turn-usage-recorder.ts';

type EmitFn = (type: TurnStreamEventType, payload: Record<string, unknown>, toolName?: string) => void;

export interface OrchestratorPlanParams {
  input: StartTurnInput & { thinkingLevel?: ThinkingLevel; orchestrate?: boolean };
  target: TargetBinding;
  turnId: string;
  thinkingLevel: ThinkingLevel;
  settings: (OrchestrationSettingsView & { customPricingCatalog?: Record<string, ModelPricing> }) | undefined;
  messages: ChatMessage[];
  resolveAdapter: (provider: ProviderId, ws: ActiveWorkspaceRunnerView | null, activeApiKeyId?: string | null) => Promise<{ adapter?: LLMProviderAdapter; apiKeyId: string | null; isFreeTier?: boolean; fallbackReason?: string }>;
  dlp: DlpSecretFirewall;
  sig: AbortSignal;
  emit: EmitFn;
  globalRegistry: GlobalRegistryService;
}

/** Runs a dedicated Orchestrator planning pass when enabled and distinct from the Active Chat model. */
export async function runOrchestratorPlanPass(p: OrchestratorPlanParams): Promise<string | null> {
  const enabled = Boolean(p.input.orchestrate ?? p.target.node?.orchestrateEnabled);
  const orch = p.settings?.orchestration?.orchestrator;
  if (!enabled || !orch?.provider || !orch?.modelId) return null;

  const orchThinking: ThinkingLevel = orch.thinkingLevel || 'auto';
  const sameModel = orch.provider === p.target.provider && orch.modelId === p.target.modelId && orchThinking === p.thinkingLevel;
  if (sameModel) return null;

  const resolved = await p.resolveAdapter(orch.provider, p.target.ws);
  if (!resolved.adapter?.chatStream || resolved.fallbackReason) return null;

  p.emit('status', {
    state: 'ORCHESTRATOR_PLANNING',
    provider: orch.provider,
    modelId: orch.modelId,
    message: `Orchestrator (${orch.provider} · ${orch.modelId}) planning turn...`,
  });

  const acc = createUsageAccumulator(orch.modelId);
  const t0 = Date.now();
  let planText = '';
  const planMessages: ChatMessage[] = [
    {
      role: 'system',
      content: 'You are the Orchestrator/Planner. Produce a concise, actionable execution plan (goals, ordered steps, key files, and whether sub-agents should be delegated). Do not emit code blocks; keep under 250 words.',
    },
    { role: 'user', content: p.input.prompt.trim() },
  ];

  try {
    for await (const c of resolved.adapter.chatStream(
      { modelId: orch.modelId, role: 'planner', messages: planMessages, thinkingLevel: orchThinking, cacheKey: `${p.target.scopeKey}:orch` },
      resolved.apiKeyId,
      p.sig,
    )) {
      if (c.type === 'text' && c.text) planText += p.dlp.scrub(c.text).sanitizedText;
      else if (c.type === 'usage' && c.usage) addUsageSample(acc, c.usage);
    }
  } catch {
    return null;
  }

  if (hasRecordedUsage(acc)) {
    const summary = computeTurnUsageSummary(acc, {
      provider: orch.provider,
      apiKeyId: resolved.apiKeyId,
      isFreeTier: Boolean(resolved.isFreeTier),
      customCatalog: p.settings?.customPricingCatalog,
    });
    recordTurnUsageLedger({
      mode: p.input.mode,
      target: { ...p.target, provider: orch.provider, modelId: orch.modelId },
      turnId: `orch-${p.turnId}`,
      apiKeyId: resolved.apiKeyId,
      role: 'orchestrator',
      acc,
      summary,
      status: 'COMPLETED',
      wasDeadEnd: false,
      latencyMs: Date.now() - t0,
      completedAt: new Date().toISOString(),
      globalRegistry: p.globalRegistry,
    });
  }

  const trimmed = planText.trim();
  if (!trimmed) return null;
  p.emit('status', {
    state: 'ORCHESTRATOR_PLAN_READY',
    provider: orch.provider,
    modelId: orch.modelId,
    plan: trimmed,
  });
  p.messages.push({
    role: 'system',
    content: `[ORCHESTRATOR PLAN (${orch.provider}/${orch.modelId})]:\n${trimmed}\n\nFollow this plan using your tools and respond clearly to the user.`,
  });
  return trimmed;
}
