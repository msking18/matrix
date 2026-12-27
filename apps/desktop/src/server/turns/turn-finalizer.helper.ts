/** @fileoverview Turn target resolution, confidence gate, retry/tool dispatch, and outcome finalization helpers. */
import { randomUUID } from 'node:crypto';
import type { AgentRole, ApiKeyRecord, ApiKeyStatus, ChatMessage, ConversationNodeRecord, LLMProviderAdapter, NormalizedToolCall, NormalizedToolDefinition, ProviderId } from '../../../../../packages/shared-types/src/index.ts';
import type { DlpSecretFirewall } from '../../../../../packages/security-vault/src/index.ts';
import type { ModelPricing } from '../../../../../packages/metering/src/index.ts';
import type { PersistedTurnView, StartTurnInput, StartTurnResult, TurnStreamEvent, TurnStreamEventType } from '../../ipc/harness-contracts.ts';
import type { GlobalRegistryService } from '../registry/global-registry-service.ts';
import { formatApiError, isAuthGatewayError } from '../../../../../packages/llm-gateway/src/index.ts';
import { ensureProjectMemoryInitialized } from '../../../../../packages/memory-bridge/src/index.ts';
import type { SubAgentCompletionReceipt } from '../subagents/subagent-completion.helper.ts';
import { executeAgentTool, type ToolExecContext } from './tools/agent-tools-executor.ts';
import { buildAgentMessages } from './agent-turn-fallback.ts';
import { createQuickChatTurnStore, createProjectTurnStore, type TurnStore } from './turn-store.ts';
import { computeRetryBudgets, parsePayloadTooLargeError } from './context/prompt-budget.ts';
import { isRetryableGatewayError } from '../../../../../packages/llm-gateway/src/adapters/adapter-utils.ts';
import { ensureStepSeparator, parseReceiptFromToolOutput, runForcedSubAgentSynthesis, runMaxStepsWrapUp } from './turn-runner-helpers.ts';
import { addUsageSample, computeTurnUsageSummary, hasRecordedUsage, recordTurnUsageLedger, type TurnUsageAccumulator } from './context/turn-usage-recorder.ts';
import type { ActiveWorkspaceRunnerView, AgentTurnRunnerDeps, RunEventListener } from './agent-turn-runner.ts';
import { wrapUntrustedToolContent } from './guards/external-content-guard.helper.ts';
import { fingerprintToolCall, hashToolResult } from './guidance/call-fingerprint.ts';
import { classifyToolError, formatStructuredToolError } from './guidance/tool-error-contract.ts';
import type { ToolLoopDetector } from './guidance/loop-detector.ts';

export interface RunChannel { controller: AbortController; replay: TurnStreamEvent[]; subscribers: Set<RunEventListener>; done: boolean; donePromise: Promise<void>; resolveDone: () => void; cleanupTimer?: ReturnType<typeof setTimeout>; ws?: ActiveWorkspaceRunnerView | null; }
export interface TargetBinding { scopeKey: string; workspaceId?: string; turnStore: TurnStore; ws: ActiveWorkspaceRunnerView | null; node?: ConversationNodeRecord; conversationId?: string; title: string; role: AgentRole; provider: ProviderId; modelId: string; isTemporary: boolean; }
type EmitFn = (type: TurnStreamEventType, payload: Record<string, unknown>, toolName?: string) => void;
export const isAbortErr = (err: unknown, signal: AbortSignal): boolean => signal.aborted || (err instanceof Error && err.name === 'AbortError');
export const scrubObj = (dlp: DlpSecretFirewall, p: Record<string, unknown>) => Object.fromEntries(Object.entries(p).map(([k, v]) => [k, typeof v === 'string' ? dlp.scrub(v).sanitizedText : v]));
const JSON_STATUS_TOOLS = new Set([
  'run_shell', 'start_background_command', 'spawn_subagent', 'cancel_subagent',
  'revert_subagent', 'set_subagent_budget', 'move_file', 'delete_file', 'save_project_memory', 'record_dead_end',
  'spawn_swarm', 'cancel_swarm', 'send_agent_message', 'resolve_swarm_conflict',
]);
export const READ_ONLY_TOOLS = new Set([
  'read_file', 'list_files', 'search_files', 'list_capabilities', 'search_memory',
  'get_file_memories', 'check_dead_ends', 'inspect_attachment', 'load_skill',
  'check_background_task', 'check_subagent', 'read_parent_context', 'search_chat_history', 'read_turn',
  'check_swarm', 'read_artifact', 'read_agent_output', 'get_usage_and_budget',
]);
export const isToolOk = (n: string, out: string): boolean => {
  if (!JSON_STATUS_TOOLS.has(n) || !out.startsWith('{')) return true;
  try { const parsed = JSON.parse(out) as { ok?: unknown; blockedReason?: unknown }; return parsed.ok !== false && !parsed.blockedReason; } catch { return true; }
};
/** Resolves project DAG node or quick chat conversation target binding for a new turn. */
export function resolveTurnTarget(deps: AgentTurnRunnerDeps, input: StartTurnInput): TargetBinding {
  if (input.mode === 'project') {
    const ws = input.workspaceId && deps.getWorkspaceById ? deps.getWorkspaceById(input.workspaceId) : deps.getActiveWorkspace(), nodeId = input.nodeId?.trim();
    if (!ws || !nodeId) throw new Error(ws ? 'nodeId is required in project mode.' : 'No active workspace available for project turn.');
    const node = ws.dagRepo.getNode(nodeId) ?? ws.dagRepo.getWorkspaceGraph(ws.projectId).nodes.find((n) => n.id === nodeId);
    if (!node) throw new Error(`Unknown conversation node "${nodeId}" in workspace.`);
    if (node.readOnly) throw new Error('Conversation node is read-only. Fork it to continue chatting in Matrix.');
    const orch = ws.getSettings?.()?.orchestration?.orchestrator, workspaceId = input.workspaceId?.trim() || ws.workspaceId || ws.projectId || 'default';
    return { scopeKey: `project:${workspaceId}:${nodeId}`, workspaceId, turnStore: createProjectTurnStore(ws.turnsRepo, { projectId: ws.projectId, nodeId }), ws, node, title: node.title, role: node.role, provider: input.provider ?? (node.activeProvider || orch?.provider) ?? 'gemini', modelId: input.modelId?.trim() || node.activeModelId?.trim() || orch?.modelId?.trim() || 'gemini-2.5-pro', isTemporary: Boolean(ws.isTemporaryNode?.(node.id)) };
  }
  const convId = input.conversationId?.trim(); if (!convId) throw new Error('conversationId is required in quick chat mode.');
  const conv = deps.globalRegistry.quickChats.get(convId); if (!conv) throw new Error(`Unknown quick chat conversation "${convId}".`);
  return { scopeKey: `quick_chat:${conv.id}`, turnStore: createQuickChatTurnStore(deps.globalRegistry.quickChats, conv.id), ws: deps.getActiveWorkspace(), conversationId: conv.id, title: conv.title, role: 'planner', provider: input.provider ?? conv.provider, modelId: input.modelId?.trim() || conv.modelId, isTemporary: false };
}
/** Attempts auth failover, context trimming, chat-only fallback, or transient 429/5xx/network backoff when a stream call fails before emitting output. */
export function tryRecoverStreamError(p: { err: unknown; attempt: number; hasOutput: boolean; maxTransientRetries?: number; apiKeyId?: string | null; provider?: ProviderId; keysRepo?: { listKeys(): ApiKeyRecord[]; updateKeyStatus(id: string, status: ApiKeyStatus): void }; input: StartTurnInput; history: PersistedTurnView[]; messages: ChatMessage[]; activeTools?: NormalizedToolDefinition[]; msgDeps: Parameters<typeof buildAgentMessages>[2]; emit: EmitFn }): { retry: boolean; activeTools?: NormalizedToolDefinition[]; delayMs?: number; nextApiKeyId?: string } {
  if (p.hasOutput) return { retry: false, activeTools: p.activeTools };
  if (isAuthGatewayError(p.err) && p.apiKeyId && p.keysRepo) {
    p.keysRepo.updateKeyStatus(p.apiKeyId, 'AUTH_FAILED');
    const backup = p.keysRepo.listKeys().find((k) => k.id !== p.apiKeyId && k.provider === p.provider && k.status === 'ACTIVE');
    if (backup) {
      p.emit('status', { state: 'API_KEY_AUTH_FAILOVER', failedKeyId: p.apiKeyId, nextKeyId: backup.id, message: `API key authentication failed; marked key AUTH_FAILED and switching to backup key "${backup.label}".` });
      return { retry: true, activeTools: p.activeTools, nextApiKeyId: backup.id };
    }
    return { retry: false, activeTools: p.activeTools };
  }
  const maxTr = Math.max(0, Math.min(10, Math.round(p.maxTransientRetries ?? 2)));
  if (maxTr > 0 && p.attempt < maxTr && isRetryableGatewayError(p.err)) {
    const delayMs = Math.min(8_000, 500 * (2 ** Math.min(p.attempt, 4)));
    p.emit('status', { state: 'TRANSIENT_ERROR_RETRY', attempt: p.attempt + 1, maxRetries: maxTr, delayMs, message: `Provider temporarily unavailable; retrying (${p.attempt + 1}/${maxTr}) in ${delayMs}ms...` });
    return { retry: true, activeTools: p.activeTools, delayMs };
  }
  if (p.attempt !== 0) return { retry: false, activeTools: p.activeTools };
  const tooLarge = parsePayloadTooLargeError(p.err);
  if (tooLarge.matched) {
    const b = computeRetryBudgets({ input: p.input, limitTokens: tooLarge.limitTokens, sysLen: p.messages[0]?.content.length ?? 0, toolsActive: Boolean(p.activeTools?.length) });
    p.messages.splice(0, p.messages.length, ...buildAgentMessages(p.input, p.history, { ...p.msgDeps, toolsEnabled: b.keepTools, maxHistoryChars: b.maxHistoryChars, maxRulesChars: b.maxRulesChars, maxFolderContextChars: b.maxFolderContextChars }));
    p.emit('status', { state: 'CONTEXT_TRIMMED_RETRY', message: 'Request exceeded provider token limit; trimmed older chat history and retrying.' });
    return { retry: true, activeTools: b.keepTools ? p.activeTools : undefined };
  }
  if (p.activeTools?.length && /support tool use|Filter by Tool Compatibility|does not support tools|tool.?use.*not supported/i.test(p.err instanceof Error ? p.err.message : String(p.err))) {
    if (p.messages[0]?.role === 'system') p.messages[0].content = buildAgentMessages(p.input, p.history, { ...p.msgDeps, toolsEnabled: false })[0]!.content;
    p.emit('status', { state: 'TOOLS_UNSUPPORTED_FALLBACK', message: 'Model does not support tool calls; retrying in chat-only mode.' });
    return { retry: true, activeTools: undefined };
  }
  return { retry: false, activeTools: p.activeTools };
}
/** True when batched `spawn_subagent` calls can run concurrently: all worktree-isolated, or all have non-empty, mutually disjoint `targetFiles`. */
export function areSpawnCallsParallelSafe(calls: NormalizedToolCall[]): boolean {
  if (calls.some((c) => c.parseError)) return false;
  if (calls.every((c) => c.arguments?.isolation === 'worktree')) return true;
  const sets = calls.map((c) => (Array.isArray(c.arguments?.targetFiles) ? (c.arguments!.targetFiles as unknown[]).map((f) => String(f).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase()).filter(Boolean) : []));
  if (sets.some((s) => s.length === 0)) return false;
  const overlap = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  for (let i = 0; i < sets.length; i++) for (let j = i + 1; j < sets.length; j++) for (const a of sets[i]!) for (const b of sets[j]!) if (overlap(a, b)) return false;
  return true;
}
/** Executes a single step's tool calls with safe contiguous read-only parallel batching and strict write barriers. */
export async function executeTurnToolCalls(p: { calls: NormalizedToolCall[]; toolCtx: ToolExecContext; target: TargetBinding; messages: ChatMessage[]; receipts: SubAgentCompletionReceipt[]; dlp: DlpSecretFirewall; sig: AbortSignal; emit: EmitFn; loopDetector?: ToolLoopDetector; executeTool?: typeof executeAgentTool }): Promise<boolean> {
  const stepBatchId = p.calls.some((c) => c.name === 'spawn_subagent') ? `batch-${randomUUID().slice(0, 10)}` : undefined;
  const execRaw = p.executeTool ?? executeAgentTool;
  const execTool: typeof executeAgentTool = async (ctx, call) => {
    try { return await execRaw(ctx, call); } catch (err) {
      if (isAbortErr(err, p.sig) || classifyToolError(call.name, err instanceof Error ? err.message : String(err), ctx.mode).class !== 'transient') throw err;
      await new Promise((r) => setTimeout(r, 250));
      if (p.sig.aborted) throw err;
      return execRaw(ctx, call);
    }
  };
  const emitStatus = (payload: Record<string, unknown>) => p.emit('status', payload);
  const toolCtxWithBrowser = p.toolCtx.onBrowserEvent && p.toolCtx.emitStatus
    ? p.toolCtx
    : { ...p.toolCtx, onBrowserEvent: p.toolCtx.onBrowserEvent ?? emitStatus, emitStatus: p.toolCtx.emitStatus ?? emitStatus };
  const liveWs = p.toolCtx.getWorkspaceSettings?.() ?? p.toolCtx.workspaceSettings;
  const canParallelRead = p.toolCtx.mode === 'project' && liveWs?.permissions?.fileRead === 'allow';
  let sawSubagent = false;
  const stepImages: NonNullable<Awaited<ReturnType<typeof executeAgentTool>>['imageAttachments']> = [];

  const recordOutcome = (call: NormalizedToolCall, outcome: { res?: { output: string; diffText?: string; editedFile?: string; harnessReminder?: string; imageAttachments?: typeof stepImages }; err?: unknown }): void => {
    const fp = fingerprintToolCall(call);
    if (outcome.err !== undefined) {
      if (isAbortErr(outcome.err, p.sig)) throw outcome.err;
      const msg = p.dlp.scrub(outcome.err instanceof Error ? outcome.err.message : String(outcome.err)).sanitizedText;
      const cls = classifyToolError(call.name, msg, p.toolCtx.mode);
      const attempt = p.loopDetector ? p.loopDetector.recordFailure({ toolName: call.name, fingerprint: fp, errorCode: cls.code, errorClass: cls.class, message: msg, resultHash: hashToolResult(msg) }).attempt : 1;
      const formatted = formatStructuredToolError({ toolName: call.name, rawError: msg, attempt, mode: p.toolCtx.mode });
      p.emit('tool_result', { callId: call.id, toolName: call.name, ok: false, output: formatted.wireText }, call.name);
      p.messages.push({ role: 'tool', toolCallId: call.id, toolName: call.name, content: formatted.wireText });
      return;
    }
    const res = outcome.res!;
    const ok = isToolOk(call.name, res.output);
    if (ok) p.loopDetector?.recordSuccess({ toolName: call.name, fingerprint: fp, resultHash: hashToolResult(res.output) });
    else {
      const cls = classifyToolError(call.name, res.output, p.toolCtx.mode);
      p.loopDetector?.recordFailure({ toolName: call.name, fingerprint: fp, errorCode: cls.code, errorClass: cls.class, message: res.output.slice(0, 200), resultHash: hashToolResult(res.output) });
    }
    if (res.diffText) p.emit('tool_diff', { callId: call.id, toolName: call.name, filePath: res.editedFile ?? '', diffText: res.diffText }, call.name);
    p.emit('tool_result', { callId: call.id, toolName: call.name, ok, output: res.output, ...(res.editedFile ? { editedFile: res.editedFile } : {}) }, call.name);
    let wireContent = wrapUntrustedToolContent(call.name, res.output);
    if (!ok) {
      const cls = classifyToolError(call.name, res.output, p.toolCtx.mode);
      wireContent = `${wireContent}\n\nFix [${cls.code} | class=${cls.class} | retryable=${cls.retryable}]: ${cls.fix}`;
    }
    if (res.harnessReminder) wireContent = `${wireContent}\n\n${res.harnessReminder}`;
    p.messages.push({ role: 'tool', toolCallId: call.id, toolName: call.name, content: wireContent });
    if (res.imageAttachments?.length) for (const img of res.imageAttachments) if (stepImages.length < 4) stepImages.push(img);
    if (call.name === 'spawn_subagent' || call.name === 'check_subagent') {
      sawSubagent = true;
      const rc = parseReceiptFromToolOutput(res.output, p.target.node?.id ?? 'root', stepBatchId ?? 'fg');
      if (rc) p.receipts.push(rc);
    }
  };

  const segments: Array<{ parallel: boolean; spawn?: boolean; items: NormalizedToolCall[] }> = [];
  for (const call of p.calls) {
    const isRo = READ_ONLY_TOOLS.has(call.name), isSpawn = call.name === 'spawn_subagent';
    const prev = segments.at(-1);
    if (isSpawn && prev?.spawn) prev.items.push(call);
    else if (isRo && prev?.parallel) prev.items.push(call);
    else segments.push({ parallel: isRo, spawn: isSpawn, items: [call] });
  }

  for (const seg of segments) {
    if (p.sig.aborted) throw p.sig.reason ?? new Error('AbortError');
    if (seg.spawn && seg.items.length >= 2 && areSpawnCallsParallelSafe(seg.items)) {
      for (const call of seg.items) p.emit('tool_start', { callId: call.id, toolName: call.name, arguments: call.arguments }, call.name);
      const settled = await Promise.all(seg.items.map(async (call) => {
        if (call.parseError) return { call, err: new Error(call.parseError) };
        try { return { call, res: await execTool(toolCtxWithBrowser, stepBatchId ? { ...call, arguments: { ...(call.arguments ?? {}), batchId: stepBatchId } } : call) }; }
        catch (err) { return { call, err }; }
      }));
      for (const item of settled) recordOutcome(item.call, item);
      continue;
    }
    if (seg.parallel && canParallelRead && seg.items.length >= 2) {
      for (const call of seg.items) p.emit('tool_start', { callId: call.id, toolName: call.name, arguments: call.arguments }, call.name);
      const settled = await Promise.all(seg.items.map(async (call) => {
        if (call.parseError) return { call, err: new Error(call.parseError) };
        try { return { call, res: await execTool(toolCtxWithBrowser, call) }; }
        catch (err) { return { call, err }; }
      }));
      for (const item of settled) recordOutcome(item.call, item);
      continue;
    }
    for (const call of seg.items) {
      if (p.sig.aborted) throw p.sig.reason ?? new Error('AbortError');
      const effectiveCall = call.name === 'spawn_subagent' && stepBatchId ? { ...call, arguments: { ...(call.arguments ?? {}), batchId: stepBatchId } } : call;
      p.emit('tool_start', { callId: call.id, toolName: call.name, arguments: call.arguments }, call.name);
      if (call.parseError) { recordOutcome(call, { err: new Error(call.parseError) }); continue; }
      try { recordOutcome(call, { res: await execTool(toolCtxWithBrowser, effectiveCall) }); }
      catch (err) { recordOutcome(call, { err }); }
    }
  }
  if (stepImages.length > 0) {
    p.messages.push({ role: 'user', content: `[Visual tool output: ${stepImages.map((i) => i.name).join(', ')}]`, attachments: stepImages });
  }
  return sawSubagent;
}
/** Runs max-steps wrap-up or forced post-sub-agent synthesis when needed and returns appended assistant text. */
export async function runTurnPostLoopWrapUp(p: { hitStepLimit: boolean; usedSubagent: boolean; postSubagentText: string; pausedGate: boolean; fullContent: string; maxSteps: number; adapter: LLMProviderAdapter; apiKeyId: string | null; target: TargetBinding; messages: ChatMessage[]; receipts: SubAgentCompletionReceipt[]; sig: AbortSignal; dlp: DlpSecretFirewall; emit: EmitFn; usageAcc: TurnUsageAccumulator }): Promise<string> {
  if (p.pausedGate) return '';
  const onUsage = (u: { inTok: number; outTok: number; cRead: number; cWrite: number; rTok: number; totalTok: number; cost: number; resolvedModel?: string }) => addUsageSample(p.usageAcc, { inputTokens: u.inTok, outputTokens: u.outTok, cachedReadTokens: u.cRead, cachedWriteTokens: u.cWrite, reasoningTokens: u.rTok, totalTokens: u.totalTok, exactCostUsd: u.cost, resolvedModelId: u.resolvedModel });
  if (p.hitStepLimit) {
    p.emit('status', { state: 'MAX_STEPS_REACHED', maxSteps: p.maxSteps, message: `Reached max agent steps (${p.maxSteps}). Reply "continue" to resume or raise Max Autonomous Tool Steps in Settings.` });
    return ensureStepSeparator(p.fullContent, p.emit, 'assistant_delta') + await runMaxStepsWrapUp({ adapter: p.adapter, apiKeyId: p.apiKeyId, modelId: p.target.modelId, role: p.target.role, messages: p.messages, maxSteps: p.maxSteps, signal: p.sig, scrub: (s) => p.dlp.scrub(s).sanitizedText, onText: (t) => p.emit('assistant_delta', { text: t }), onUsage });
  }
  if (p.usedSubagent && !p.postSubagentText.trim()) return ensureStepSeparator(p.fullContent, p.emit, 'assistant_delta') + await runForcedSubAgentSynthesis({ adapter: p.adapter, apiKeyId: p.apiKeyId, modelId: p.target.modelId, role: p.target.role, messages: p.messages, receipts: p.receipts, signal: p.sig, scrub: (s) => p.dlp.scrub(s).sanitizedText, onText: (t) => p.emit('assistant_delta', { text: t }), onUsage });
  return '';
}
/** Persists completed/warning/paused turn outcome, records usage ledger, updates DAG node, and emits `turn_completed`. */
export function finalizeTurnSuccess(p: { mode: 'project' | 'quick_chat'; nodeModel?: { provider: ProviderId; modelId: string }; turnId: string; ckptId?: string; target: TargetBinding; usageAcc: TurnUsageAccumulator; resolvedApiKeyId: string | null; resolvedIsFreeTier: boolean; warningCode?: string; pausedGate: boolean; fullContent: string; fullReasoning: string; t0: number; customCatalog?: Record<string, ModelPricing>; globalRegistry: GlobalRegistryService; eventBus?: { publish(evt: { topic: string; source: string; workspaceId?: string; payload: Record<string, unknown> }): unknown }; emit: EmitFn }): void {
  if (p.usageAcc.resolvedModel && p.usageAcc.resolvedModel !== p.target.modelId) p.emit('status', { state: 'MODEL_ALIAS_RESOLVED', requestedModelId: p.target.modelId, resolvedModelId: p.usageAcc.resolvedModel, message: `Requested ${p.target.modelId} → served by ${p.usageAcc.resolvedModel}` });
  const completedAt = new Date().toISOString(), summary = computeTurnUsageSummary(p.usageAcc, { provider: p.target.provider, apiKeyId: p.resolvedApiKeyId, isFreeTier: p.resolvedIsFreeTier, warningCode: p.warningCode, customCatalog: p.customCatalog }), finalStatus = p.pausedGate ? 'PAUSED_GATE' : p.warningCode ? 'WARNING' : 'COMPLETED';
  p.target.turnStore.updateTurnOutcome(p.turnId, { status: finalStatus, provider: p.target.provider, modelId: summary.resolvedModel, content: p.fullContent, reasoningText: p.fullReasoning, costUsd: summary.costUsd, inputCostUsd: summary.inputCostUsd, outputCostUsd: summary.outputCostUsd, totalTokens: summary.totalTokens, inputTokens: summary.promptTokens, outputTokens: summary.completionTokens, completedAt });
  if (summary.totalTokens > 0) recordTurnUsageLedger({ mode: p.mode, target: p.target, turnId: p.turnId, apiKeyId: p.resolvedApiKeyId, role: p.target.role, acc: p.usageAcc, summary, status: finalStatus, wasDeadEnd: Boolean(p.warningCode), latencyMs: Date.now() - p.t0, completedAt, globalRegistry: p.globalRegistry, eventBus: p.eventBus });
  if (p.target.ws?.provRepo && summary.costUsd >= 0) {
    const upstreamProvider = (p.usageAcc as TurnUsageAccumulator & { upstreamProvider?: string | null }).upstreamProvider ?? null;
    p.target.ws.provRepo.backfillTurnSpanMetadata(p.turnId, { totalCostUsd: summary.costUsd, resolvedModelId: summary.resolvedModel, upstreamProvider });
  }
  if (p.mode === 'project' && p.target.ws && p.target.node && !p.target.isTemporary) p.target.ws.dagRepo.updateNodeStatus(p.target.node.id, p.pausedGate ? 'PAUSED_GATE' : 'IDLE', { activeProvider: p.nodeModel?.provider ?? p.target.provider, activeModelId: p.nodeModel?.modelId ?? p.target.modelId, ...(p.ckptId ? { checkpointTreeHash: p.ckptId } : {}) });
  if (p.mode === 'project' && p.target.ws && !p.target.isTemporary && finalStatus === 'COMPLETED') {
    const wsSettings = p.target.ws.getSettings?.();
    if ((wsSettings?.memoryBackend ?? 'builtin') === 'builtin' && (wsSettings?.agMemoryAutoHydrate ?? true)) {
      try {
        ensureProjectMemoryInitialized(p.target.ws.workspaceDir, { dataRoot: p.target.ws.scanner?.getAgMemoryDataDir?.() });
      } catch { /* non-fatal empty-stub refresh */ }
    }
  }
  p.emit('turn_completed', { turnId: p.turnId, status: finalStatus, ...(p.warningCode ? { warning: p.warningCode } : {}), content: p.fullContent, reasoningText: p.fullReasoning, costUsd: summary.costUsd, inputCostUsd: summary.inputCostUsd, outputCostUsd: summary.outputCostUsd, totalTokens: summary.totalTokens, inputTokens: summary.promptTokens, outputTokens: summary.completionTokens, cachedReadTokens: p.usageAcc.cRead, cachedWriteTokens: p.usageAcc.cWrite, lastStepPromptTokens: summary.lastStepPromptTokens, resolvedModelId: summary.resolvedModel, ...(p.ckptId ? { checkpointId: p.ckptId } : {}) });
}
/** Persists aborted or failed turn outcome, records dead-end usage when present, and emits `turn_aborted`/`turn_error`. */
export function finalizeTurnFailure(p: { err: unknown; sig: AbortSignal; mode: 'project' | 'quick_chat'; turnId: string; target: TargetBinding; usageAcc: TurnUsageAccumulator; resolvedApiKeyId: string | null; resolvedIsFreeTier: boolean; fullContent: string; fullReasoning: string; t0: number; dlp: DlpSecretFirewall; globalRegistry: GlobalRegistryService; eventBus?: { publish(evt: { topic: string; source: string; workspaceId?: string; payload: Record<string, unknown> }): unknown }; emit: EmitFn }): void {
  const completedAt = new Date().toISOString(), aborted = isAbortErr(p.err, p.sig), status = aborted ? 'ABORTED' : 'FAILED', customCatalog = (p.target.ws?.getSettings?.() ?? p.globalRegistry.settings.getGlobalSettings()).customPricingCatalog;
  const summary = hasRecordedUsage(p.usageAcc) ? computeTurnUsageSummary(p.usageAcc, { provider: p.target.provider, apiKeyId: p.resolvedApiKeyId, isFreeTier: p.resolvedIsFreeTier, customCatalog }) : null;
  if (summary) recordTurnUsageLedger({ mode: p.mode, target: p.target, turnId: p.turnId, apiKeyId: p.resolvedApiKeyId, role: p.target.role, acc: p.usageAcc, summary, status, wasDeadEnd: true, latencyMs: Date.now() - p.t0, completedAt, globalRegistry: p.globalRegistry, eventBus: p.eventBus });
  const uPatch = summary ? { modelId: summary.resolvedModel, costUsd: summary.costUsd, inputCostUsd: summary.inputCostUsd, outputCostUsd: summary.outputCostUsd, totalTokens: summary.totalTokens, inputTokens: summary.promptTokens, outputTokens: summary.completionTokens } : {};
  if (p.mode === 'project' && p.target.ws && p.target.node && !p.target.isTemporary) {
    try { p.target.ws.dagRepo.updateNodeStatus(p.target.node.id, aborted ? 'IDLE' : 'FAILED'); } catch { /* ignore if DB closing */ }
  }
  if (aborted) { p.target.turnStore.updateTurnOutcome(p.turnId, { status, content: p.fullContent, reasoningText: p.fullReasoning, ...uPatch, completedAt }); p.emit('turn_aborted', { turnId: p.turnId, status, content: p.fullContent, reasoningText: p.fullReasoning, ...uPatch }); return; }
  const rawMsg = p.dlp.scrub(p.err instanceof Error ? p.err.message : String(p.err)).sanitizedText, fmt = formatApiError(rawMsg, { provider: p.target.provider, modelId: p.target.modelId });
  p.target.turnStore.updateTurnOutcome(p.turnId, { status, content: p.fullContent || fmt.summary, reasoningText: p.fullReasoning, ...uPatch, completedAt });
  p.emit('turn_error', { turnId: p.turnId, status, error: fmt.summary, ...(fmt.detail ? { errorDetail: fmt.detail } : {}), ...uPatch });
}
