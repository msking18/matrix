/** @fileoverview Two-tier Orchestrator/Planner pass invoked before Active Chat execution when enabled. */
import { randomUUID } from 'node:crypto';
import type { ChatMessage, LLMProviderAdapter, NormalizedToolCall, NormalizedToolDefinition, ProviderId, ThinkingLevel } from '../../../../../packages/shared-types/src/index.ts';
import type { DlpSecretFirewall } from '../../../../../packages/security-vault/src/index.ts';
import type { ModelPricing } from '../../../../../packages/metering/src/index.ts';
import type { StartTurnInput, TurnStreamEventType } from '../../ipc/harness-contracts.ts';
import type { GlobalRegistryService } from '../registry/global-registry-service.ts';
import type { OrchestrationSettingsView } from '../subagents/subagent-runner.ts';
import type { ActiveWorkspaceRunnerView } from './agent-turn-runner.ts';
import type { TargetBinding } from './turn-finalizer.helper.ts';
import { addUsageSample, computeTurnUsageSummary, createUsageAccumulator, hasRecordedUsage, recordTurnUsageLedger } from './turn-usage-recorder.ts';
import { buildStepWireMessages } from './context-compactor.helper.ts';

type EmitFn = (type: TurnStreamEventType, payload: Record<string, unknown>, toolName?: string) => void;

/** Strict allowlist of read-only inspection tools available to the Planner pass (MX-122). */
export const PLANNER_READ_ONLY_TOOLS = new Set([
  'read_file', 'list_files', 'search_files', 'search_memory', 'get_file_memories', 'check_dead_ends', 'list_tasks',
]);

/** Filters `tools` down to read-only inspection tools safe for the Planner pass. */
export function filterPlannerReadOnlyTools(tools?: NormalizedToolDefinition[]): NormalizedToolDefinition[] {
  return Array.isArray(tools) ? tools.filter((t) => PLANNER_READ_ONLY_TOOLS.has(t.name)) : [];
}

export interface OrchestratorPlanParams {
  input: StartTurnInput & { thinkingLevel?: ThinkingLevel; orchestrate?: boolean };
  target: TargetBinding;
  turnId: string;
  thinkingLevel: ThinkingLevel;
  settings: (OrchestrationSettingsView & { customPricingCatalog?: Record<string, ModelPricing>; anthropicCacheTtl?: '5m' | '1h'; openaiCacheRetention?: 'in_memory' | '24h' }) | undefined;
  messages: ChatMessage[];
  resolveAdapter: (provider: ProviderId, ws: ActiveWorkspaceRunnerView | null, activeApiKeyId?: string | null) => Promise<{ adapter?: LLMProviderAdapter; apiKeyId: string | null; isFreeTier?: boolean; fallbackReason?: string }>;
  dlp: DlpSecretFirewall;
  sig: AbortSignal;
  emit: EmitFn;
  globalRegistry: GlobalRegistryService;
  tools?: NormalizedToolDefinition[];
  executeTool?: (call: NormalizedToolCall) => Promise<{ output: string }>;
  maxPlanSteps?: number;
}

/** Preserves both the start and end of a long turn so conclusions/next-steps aren't chopped off. */
export function clipHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = Math.max(80, Math.floor(maxChars * 0.35));
  const tail = Math.max(120, maxChars - head);
  return `${text.slice(0, head)}\n…[middle omitted]…\n${text.slice(-tail)}`;
}

function buildPlannerRecentContext(
  messages: ChatMessage[],
  opts: { excludeLast?: boolean; maxTurns: number; latestMaxChars: number; olderMaxChars: number },
): ChatMessage[] {
  const filtered = messages.filter(
    (m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim().length > 0,
  );
  const sliced = (opts.excludeLast ? filtered.slice(0, -1) : filtered).slice(-opts.maxTurns);
  return sliced.map((m, idx) => {
    const budget = idx >= sliced.length - 2 ? opts.latestMaxChars : opts.olderMaxChars;
    return { role: m.role, content: clipHeadTail(m.content, budget) };
  });
}

/** Returns true for short affirmative follow-ups that don't need a fresh upfront planning pass. */
export function isTrivialContinuationPrompt(prompt: string): boolean {
  const t = prompt.trim();
  if (!t || t.length >= 48 || /re-?plan/i.test(t)) return false;
  return /^(?:(?:yes|yep|yeah|ok|okay|sure|alright|sounds good)[,.\s]+(?:please\s+|you\s+can\s+)?)?(?:proceed|continue|go ahead|do it|carry on|keep going|approved?|yes|yep|yeah|ok|okay|sure|looks good|lgtm)[\s.!?,]*$/i.test(t);
}

/** Runs a dedicated Orchestrator planning pass when enabled and distinct from the Active Chat model. */
export async function runOrchestratorPlanPass(p: OrchestratorPlanParams): Promise<string | null> {
  const enabled = Boolean(p.input.orchestrate ?? p.target.node?.orchestrateEnabled);
  const orch = p.settings?.orchestration?.orchestrator;
  if (!enabled || !orch?.provider || !orch?.modelId) return null;

  const orchThinking: ThinkingLevel = orch.thinkingLevel || 'auto';
  const sameModel = orch.provider === p.target.provider && orch.modelId === p.target.modelId && orchThinking === p.thinkingLevel;
  if (sameModel) return null;

  const promptText = p.input.prompt.trim();
  // Skip planning on synthetic sub-agent completion acknowledgements.
  if (!promptText || promptText.startsWith('[SUBAGENT_COMPLETION_ACK]')) return null;

  // Include recent user/assistant turns preserving the tail of the latest turn so follow-ups have full context.
  const recentContext = buildPlannerRecentContext(p.messages, {
    excludeLast: true,
    maxTurns: 6,
    latestMaxChars: 6_000,
    olderMaxChars: 1_800,
  });
  if (isTrivialContinuationPrompt(promptText) && recentContext.length > 0) return null;

  const resolved = await p.resolveAdapter(orch.provider, p.target.ws, (orch as { apiKeyId?: string }).apiKeyId);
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
  let emittedPlannerThought = false;
  const readOnlyTools = p.executeTool ? filterPlannerReadOnlyTools(p.tools) : [];
  const maxSteps = Math.max(1, Math.min(6, Math.round(p.maxPlanSteps ?? 4)));
  const toolHint = readOnlyTools.length > 0
    ? ` You have read-only inspection tools (${readOnlyTools.map((t) => t.name).join(', ')}); use up to ${maxSteps - 1} quick step(s) to inspect relevant files before writing your plan.`
    : '';
  const cacheTtl: 'extended' | undefined =
    ((orch.provider === 'anthropic' || orch.provider === 'openrouter') && p.settings?.anthropicCacheTtl === '1h') ||
    (orch.provider === 'openai' && p.settings?.openaiCacheRetention === '24h')
      ? 'extended'
      : undefined;
  const planMessages: ChatMessage[] = [
    {
      role: 'system',
      cacheBreakpoint: true,
      content: `You are the Planner (Orchestrator) in a 2-tier system. The Executor (${p.target.provider}/${p.target.modelId}) has workspace file/shell tools and can delegate isolated sub-tasks via spawn_subagent.${toolHint} Using the conversation history and any inspected files, produce a concise, actionable execution plan (goals, ordered steps, key files, which isolated steps should use spawn_subagent, and a brief "Re-plan if:" line). Stay grounded—do not invent file paths. Do not emit code blocks; keep under 250 words.`,
    },
    ...recentContext,
    { role: 'user', content: promptText },
  ];

  let failed = false;
  try {
    for (let step = 0; step < maxSteps; step += 1) {
      let stepText = '';
      const calls: NormalizedToolCall[] = [];
      const stepTools = step < maxSteps - 1 && readOnlyTools.length > 0 ? readOnlyTools : undefined;
      for await (const c of resolved.adapter.chatStream(
        { modelId: orch.modelId, role: 'planner', messages: buildStepWireMessages(planMessages), ...(stepTools ? { tools: stepTools } : {}), thinkingLevel: orchThinking, cacheKey: `${p.target.scopeKey}:orch`, ...(cacheTtl ? { cacheTtl } : {}) },
        resolved.apiKeyId,
        p.sig,
      )) {
        if (c.type === 'thought') {
          const rawThought = c.text ?? c.reasoningContent;
          if (rawThought) {
            const prefix = emittedPlannerThought ? '' : `[Planner (${orch.modelId})]\n`;
            emittedPlannerThought = true;
            p.emit('thought_delta', { text: `${prefix}${p.dlp.scrub(rawThought).sanitizedText}`, source: 'planner' });
          }
        } else if (c.type === 'text' && c.text) stepText += p.dlp.scrub(c.text).sanitizedText;
        else if (c.type === 'tool_call' && c.toolCall) calls.push(c.toolCall);
        else if (c.type === 'usage' && c.usage) addUsageSample(acc, c.usage);
      }
      if (stepText.trim()) planText = stepText;
      if (calls.length === 0 || !stepTools) break;
      planMessages.push({ role: 'assistant', content: stepText || '', toolCalls: calls });
      for (const tc of calls) {
        if (!PLANNER_READ_ONLY_TOOLS.has(tc.name) || !p.executeTool) {
          planMessages.push({ role: 'tool', toolCallId: tc.id, toolName: tc.name, content: JSON.stringify({ ok: false, error: 'Planner is restricted to read-only inspection tools.' }) });
          continue;
        }
        const plannerCallId = `planner-${step}-${tc.id}`;
        p.emit('tool_start', { callId: plannerCallId, toolName: tc.name, arguments: tc.arguments ?? {}, source: 'planner' }, tc.name);
        let out = '';
        let ok = true;
        try {
          const res = await p.executeTool(tc);
          out = p.dlp.scrub(res?.output ?? '').sanitizedText;
        } catch (toolErr) {
          ok = false;
          out = JSON.stringify({ ok: false, error: toolErr instanceof Error ? toolErr.message : String(toolErr) });
        }
        if (out.length > 6_000) out = `${out.slice(0, 6_000)}\n…[truncated]`;
        p.emit('tool_result', { callId: plannerCallId, toolName: tc.name, ok, output: out, source: 'planner' }, tc.name);
        planMessages.push({ role: 'tool', toolCallId: tc.id, toolName: tc.name, content: out });
      }
    }
  } catch {
    failed = true;
  } finally {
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
        status: failed ? 'FAILED' : 'COMPLETED',
        wasDeadEnd: false,
        latencyMs: Date.now() - t0,
        completedAt: new Date().toISOString(),
        globalRegistry: p.globalRegistry,
      });
    }
  }
  if (failed) return null;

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
    content: `[ORCHESTRATOR PLAN (${orch.provider}/${orch.modelId})]:\n${trimmed}\n\nFollow this plan using your tools. If an assumption fails, a step fails twice, or a design decision arises, call consult_planner to escalate back to the Planner.`,
  });
  return trimmed;
}

/** Mid-run escalation: lets the Executor hand back to the Planner with a status report for a revised plan. */
export async function runPlannerConsultation(
  p: OrchestratorPlanParams & { reason: string; statusReport: string },
): Promise<string | null> {
  const orch = p.settings?.orchestration?.orchestrator;
  if (!orch?.provider || !orch?.modelId) return null;
  const orchThinking: ThinkingLevel = orch.thinkingLevel || 'auto';
  const resolved = await p.resolveAdapter(orch.provider, p.target.ws, (orch as { apiKeyId?: string }).apiKeyId);
  if (!resolved.adapter?.chatStream || resolved.fallbackReason) return null;

  p.emit('status', {
    state: 'ORCHESTRATOR_PLANNING',
    provider: orch.provider,
    modelId: orch.modelId,
    isEscalation: true,
    reason: p.reason,
    message: `Planner Escalation (${orch.provider} · ${orch.modelId}): ${p.reason}`,
  });

  const acc = createUsageAccumulator(orch.modelId);
  const t0 = Date.now();
  let planText = '';
  let emittedPlannerThought = false;
  const readOnlyTools = p.executeTool ? filterPlannerReadOnlyTools(p.tools) : [];
  const maxSteps = Math.max(1, Math.min(4, Math.round(p.maxPlanSteps ?? 3)));
  const recentContext = buildPlannerRecentContext(p.messages, {
    excludeLast: false,
    maxTurns: 6,
    latestMaxChars: 5_000,
    olderMaxChars: 1_500,
  });

  const cacheTtl: 'extended' | undefined =
    ((orch.provider === 'anthropic' || orch.provider === 'openrouter') && p.settings?.anthropicCacheTtl === '1h') ||
    (orch.provider === 'openai' && p.settings?.openaiCacheRetention === '24h')
      ? 'extended'
      : undefined;
  const planMessages: ChatMessage[] = [
    {
      role: 'system',
      cacheBreakpoint: true,
      content: `You are the Planner (Orchestrator) handling a mid-run escalation from the Executor (${p.target.provider}/${p.target.modelId}). Review the Executor's status report and produce a concise revised plan or decision (under 200 words, no code blocks).`,
    },
    ...recentContext,
    { role: 'user', content: `Escalation Reason: ${p.reason}\n\nExecutor Status Report:\n${p.statusReport}` },
  ];

  let failed = false;
  try {
    for (let step = 0; step < maxSteps; step += 1) {
      let stepText = '';
      const calls: NormalizedToolCall[] = [];
      const stepTools = step < maxSteps - 1 && readOnlyTools.length > 0 ? readOnlyTools : undefined;
      for await (const c of resolved.adapter.chatStream(
        { modelId: orch.modelId, role: 'planner', messages: buildStepWireMessages(planMessages), ...(stepTools ? { tools: stepTools } : {}), thinkingLevel: orchThinking, cacheKey: `${p.target.scopeKey}:orch`, ...(cacheTtl ? { cacheTtl } : {}) },
        resolved.apiKeyId,
        p.sig,
      )) {
        if (c.type === 'thought') {
          const rawThought = c.text ?? c.reasoningContent;
          if (rawThought) {
            const prefix = emittedPlannerThought ? '' : `[Planner Escalation (${orch.modelId})]\n`;
            emittedPlannerThought = true;
            p.emit('thought_delta', { text: `${prefix}${p.dlp.scrub(rawThought).sanitizedText}`, source: 'planner' });
          }
        } else if (c.type === 'text' && c.text) stepText += p.dlp.scrub(c.text).sanitizedText;
        else if (c.type === 'tool_call' && c.toolCall) calls.push(c.toolCall);
        else if (c.type === 'usage' && c.usage) addUsageSample(acc, c.usage);
      }
      if (stepText.trim()) planText = stepText;
      if (calls.length === 0 || !stepTools) break;
      planMessages.push({ role: 'assistant', content: stepText || '', toolCalls: calls });
      for (const tc of calls) {
        if (!PLANNER_READ_ONLY_TOOLS.has(tc.name) || !p.executeTool) {
          planMessages.push({ role: 'tool', toolCallId: tc.id, toolName: tc.name, content: JSON.stringify({ ok: false, error: 'Planner is restricted to read-only inspection tools.' }) });
          continue;
        }
        const plannerCallId = `planner-esc-${step}-${tc.id}`;
        p.emit('tool_start', { callId: plannerCallId, toolName: tc.name, arguments: tc.arguments ?? {}, source: 'planner' }, tc.name);
        let out = '';
        let ok = true;
        try { out = p.dlp.scrub((await p.executeTool(tc))?.output ?? '').sanitizedText; }
        catch (err) { ok = false; out = JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }); }
        if (out.length > 6_000) out = `${out.slice(0, 6_000)}\n…[truncated]`;
        p.emit('tool_result', { callId: plannerCallId, toolName: tc.name, ok, output: out, source: 'planner' }, tc.name);
        planMessages.push({ role: 'tool', toolCallId: tc.id, toolName: tc.name, content: out });
      }
    }
  } catch {
    failed = true;
  } finally {
    if (hasRecordedUsage(acc)) {
      const summary = computeTurnUsageSummary(acc, { provider: orch.provider, apiKeyId: resolved.apiKeyId, isFreeTier: Boolean(resolved.isFreeTier), customCatalog: p.settings?.customPricingCatalog });
      recordTurnUsageLedger({
        mode: p.input.mode, target: { ...p.target, provider: orch.provider, modelId: orch.modelId },
        turnId: `orch-esc-${p.turnId}-${randomUUID().slice(0, 8)}`, apiKeyId: resolved.apiKeyId, role: 'orchestrator', acc, summary,
        status: failed ? 'FAILED' : 'COMPLETED', wasDeadEnd: false, latencyMs: Date.now() - t0, completedAt: new Date().toISOString(), globalRegistry: p.globalRegistry,
      });
    }
  }
  if (failed) return null;

  const trimmed = planText.trim();
  if (!trimmed) return null;
  p.emit('status', { state: 'ORCHESTRATOR_PLAN_READY', provider: orch.provider, modelId: orch.modelId, isEscalation: true, reason: p.reason, plan: trimmed });
  return trimmed;
}
