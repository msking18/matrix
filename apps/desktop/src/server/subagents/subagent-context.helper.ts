/** @fileoverview Sub-agent system prompt/tool context assembly, DAG setup, tool execution, and outcome finalization. */
import { randomUUID } from 'node:crypto';
import type { AgentRole, ChatMessage, ConversationNodeStatus, NormalizedToolCall, NormalizedToolDefinition, ProviderId } from '../../../../../packages/shared-types/src/index.ts';
import type { ModelPricing } from '../../../../../packages/metering/src/index.ts';
import type { TurnStreamEventType } from '../../ipc/harness-contracts.ts';
import type { SubAgentStepLog } from '../../ipc/rules-subagent-contracts.ts';
import { formatScopedRulesContext } from '../customizations/rule-frontmatter.helper.ts';
import { formatThinkingVerbosityDirective } from '../turns/agent-turn-fallback.ts';
import { formatAvailableMcpIndex, formatAvailableSkillsIndex } from '../turns/context/capabilities-prompt.helper.ts';
import { buildSessionEagerMcpTools } from '../turns/guards/mcp-eager-tools.helper.ts';
import { getModeToolDefinitions, type ToolExecContext } from '../turns/tools/agent-tools-executor.ts';
import { createProjectTurnStore, type TurnStore } from '../turns/turn-store.ts';
import { computeTurnUsageSummary, hasRecordedUsage, resolveAvgLlmLatencyMs, type TurnUsageAccumulator } from '../turns/context/turn-usage-recorder.ts';
import { formatStructuredToolError, classifyToolError } from '../turns/guidance/tool-error-contract.ts';
import { fingerprintToolCall, hashToolResult } from '../turns/guidance/call-fingerprint.ts';
import type { ToolLoopDetector } from '../turns/guidance/loop-detector.ts';
import type { SubAgentDelegationParams } from './subagent-runner.ts';

export const isModel404 = (err: unknown): boolean => {
  const e = err as { status?: number; statusCode?: number } | undefined;
  return e?.status === 404 || e?.statusCode === 404 || /\b404\b|not[_\s-]?found|model.*does not exist|unknown model/i.test(err instanceof Error ? err.message : String(err ?? ''));
};

/** Creates the temporary AGENT_BRANCH DAG node, edge, and turn store when delegating in a project workspace. */
export function setupSubAgentDagAndStore(p: { fastPath?: boolean; parentTarget: SubAgentDelegationParams['parentTarget']; rt: SubAgentDelegationParams['rt']; subId: string; subCkptId: string; childRole: AgentRole; task: string; provider: ProviderId; modelId: string }): { childNodeId?: string; turnStore?: TurnStore; assistantTurnId?: string } {
  const { parentTarget, rt } = p;
  if (p.fastPath || parentTarget.mode !== 'project' || !parentTarget.projectId || !parentTarget.nodeId || !rt?.dagRepo || parentTarget.isTemporary) return {};
  const now = new Date().toISOString(), childNodeId = p.subId;
  rt.dagRepo.createNode({ id: childNodeId, projectId: parentTarget.projectId, parentNodeId: parentTarget.nodeId, nodeType: 'AGENT_BRANCH', title: `Sub-agent (${p.childRole}): ${p.task.trim().slice(0, 48)}`, role: p.childRole, activeProvider: p.provider, activeModelId: p.modelId, memoryNodeIds: [], status: 'RUNNING', createdAt: now });
  rt.dagRepo.createEdge({ id: `edge-${randomUUID().slice(0, 12)}`, projectId: parentTarget.projectId, sourceNodeId: parentTarget.nodeId, targetNodeId: childNodeId, edgeType: 'SEQUENTIAL', createdAt: now });
  if (!rt.turnsRepo) return { childNodeId };
  const turnStore = createProjectTurnStore(rt.turnsRepo, { projectId: parentTarget.projectId, nodeId: childNodeId });
  turnStore.createTurn({ role: 'user', status: 'COMPLETED', provider: p.provider, modelId: p.modelId, content: p.task.trim() });
  const assistantTurnId = turnStore.createTurn({ role: 'assistant', status: 'STREAMING', provider: p.provider, modelId: p.modelId, content: '', checkpointId: p.subCkptId }).id;
  return { childNodeId, turnStore, assistantTurnId };
}

const SUBAGENT_EXCLUDED_TOOLS = new Set([
  'set_tasks',
  'spawn_subagent', 'check_subagent', 'cancel_subagent', 'revert_subagent', 'set_subagent_budget',
  'spawn_swarm', 'check_swarm', 'cancel_swarm', 'resolve_swarm_conflict',
]);
const SUBAGENT_MAX_SYS_CHARS = 9000;

/** Assembles sub-agent tool definitions, system/user message array, and scoped {@link ToolExecContext}. */
export function buildSubAgentContext(p: { childRole: AgentRole; task: string; targetFiles?: string[]; priorMessages?: ChatMessage[]; parentTarget: SubAgentDelegationParams['parentTarget']; rt: SubAgentDelegationParams['rt']; subId?: string; childNodeId?: string; turnId?: string; subCkptId: string; provider: ProviderId; modelId: string; apiKeyId: string | null; includeBuiltinMemory?: boolean; thinkingVerbosity?: 'concise' | 'verbose'; workspaceSettings?: ToolExecContext['workspaceSettings']; authorizeTool?: ToolExecContext['authorizeTool']; signal: AbortSignal; isolation?: 'shared' | 'worktree' }): { tools: NormalizedToolDefinition[]; messages: ChatMessage[]; toolCtx: ToolExecContext } {
  const includeBuiltinMemory = p.includeBuiltinMemory !== false;
  const eager = buildSessionEagerMcpTools(p.rt?.mcpRegistry, p.workspaceSettings);
  const tools: NormalizedToolDefinition[] = [
    ...getModeToolDefinitions(p.parentTarget.mode, { includeBuiltinMemory }).filter((t) => !SUBAGENT_EXCLUDED_TOOLS.has(t.name)),
    ...eager.tools,
  ];
  const disabledRules = new Set(p.workspaceSettings?.disabledRules ?? []);
  const enabledRules = (p.rt?.scanner?.scanRules() ?? [])
    .filter((r) => p.parentTarget.mode !== 'quick_chat' || r.scope !== 'WORKSPACE')
    .filter((r) => r.enabled !== false && !disabledRules.has(`${r.scope}:${r.sourceName}`));
  const header = [
    `You are a focused ${p.childRole} sub-agent. Platform: ${process.platform}${process.platform === 'win32' ? ' (run_shell uses cmd.exe — avoid `;` chaining, `export VAR=`, or single-quoted args; prefer one command per run_shell call)' : ''}. Complete the assigned sub-task concisely and accurately.`,
    p.targetFiles?.length ? `Target files: ${p.targetFiles.join(', ')}` : '',
    `Tools: read_file, list_files, search_files to inspect; prefer edit_file or multi_edit for targeted changes, write_file for new files/rewrites, move_file/delete_file for file ops; run_shell or background task tools for commands${includeBuiltinMemory ? '; search_memory/get_file_memories/check_dead_ends for context' : ''}. Batch independent read_file/search_files calls in one response. Never fabricate tool outputs.`,
    formatThinkingVerbosityDirective(p.thinkingVerbosity),
  ].filter(Boolean).join('\n');
  const skillsIdx = formatAvailableSkillsIndex(p.rt?.scanner, { mode: p.parentTarget.mode, disabledSkills: p.workspaceSettings?.disabledSkills, maxChars: 1200 });
  const mcpIdx = formatAvailableMcpIndex(p.rt?.mcpRegistry, { mode: p.parentTarget.mode, workspaceSettings: p.workspaceSettings, maxChars: 800 });
  const prefixBlock = [header, skillsIdx, mcpIdx].filter(Boolean).join('\n\n');
  const rulesText = formatScopedRulesContext(enabledRules, { mode: p.parentTarget.mode, activePaths: p.targetFiles, maxChars: Math.max(200, SUBAGENT_MAX_SYS_CHARS - prefixBlock.length - 12) });
  const sysContent = (rulesText ? `${prefixBlock}\n\nRules:\n${rulesText}` : prefixBlock).slice(0, SUBAGENT_MAX_SYS_CHARS);
  const sysMsg: ChatMessage = { role: 'system', content: sysContent, cacheBreakpoint: true };
  const messages: ChatMessage[] = p.priorMessages?.length ? [sysMsg, ...p.priorMessages, { role: 'user', content: p.task.trim() }] : [sysMsg, { role: 'user', content: p.task.trim() }];
  const mb = (p.rt as { mailbox?: { send(i: Record<string, unknown>): { ok: boolean; message?: { id?: string } } } } | null)?.mailbox;
  const toolCtx: ToolExecContext = {
    mode: p.parentTarget.mode, workspaceDir: p.rt?.workspaceDir, memoryWorkspaceDir: p.rt?.memoryWorkspaceDir, workspaceId: p.parentTarget.workspaceId,
    projectId: p.parentTarget.projectId, nodeId: p.parentTarget.nodeId ?? p.childNodeId, turnId: p.turnId, checkpointId: p.subCkptId,
    provider: p.provider, modelId: p.modelId, apiKeyId: p.apiKeyId, dlpFirewall: p.rt?.dlpFirewall, turnService: p.rt?.turnService,
    backgroundTaskManager: p.rt?.backgroundTaskManager, provRepo: p.parentTarget.isTemporary ? undefined : p.rt?.provRepo,
    scanner: p.rt?.scanner, skillsManager: p.rt?.skillsManager, mcpRegistry: p.rt?.mcpRegistry, eagerMcpToolMap: eager.nameMap, workspaceSettings: p.workspaceSettings,
    authorizeTool: p.authorizeTool, signal: p.signal, tasksRepo: p.rt?.tasksRepo, fileLeaseGuard: p.rt?.fileLeaseGuard,
    isSharedTree: p.rt?.isSharedTree ?? (p.isolation === 'worktree' ? false : true),
    swarmMailbox: mb as ToolExecContext['swarmMailbox'],
    swarmArtifactStore: (p.rt as { artifactStore?: ToolExecContext['swarmArtifactStore'] } | null)?.artifactStore,
    agentId: p.childNodeId ?? p.subId ?? p.subCkptId,
    agentName: p.childRole,
    sendAgentMessage: mb ? async (args) => {
      const res = mb.send({ projectId: p.parentTarget.projectId || 'default', workspaceId: p.parentTarget.workspaceId, fromAgentId: p.childNodeId ?? p.subId ?? p.subCkptId, fromName: p.childRole, to: String(args.to ?? 'coordinator'), kind: args.kind ?? 'status', summary: String(args.summary ?? ''), artifactIds: Array.isArray(args.artifactIds) ? args.artifactIds.map(String) : [], filePaths: Array.isArray(args.filePaths) ? args.filePaths.map(String) : [] });
      return { ok: res.ok, messageId: res.message?.id };
    } : undefined,
  };
  return { tools, messages, toolCtx };
}

/** Executes a sub-agent step's tool calls, recording diffs, step logs, edited files, and tool messages. */
export async function executeSubAgentToolCalls(p: { calls: NormalizedToolCall[]; toolCtx: ToolExecContext; executeTool: SubAgentDelegationParams['executeTool']; messages: ChatMessage[]; editedFiles: Set<string>; signal: AbortSignal; subId: string; childNodeId?: string; scrub: (s: string) => string; loopDetector?: ToolLoopDetector; emitProgress: SubAgentDelegationParams['emitProgress']; emitTurn: (t: TurnStreamEventType, payload: Record<string, unknown>, toolName?: string) => void; pushStep: (s: Omit<SubAgentStepLog, 'seq' | 'createdAt'>) => void }): Promise<void> {
  const stepImages: Array<{ kind: 'image'; name: string; mimeType: string; contentBase64: string }> = [];
  for (const call of p.calls) {
    if (p.signal.aborted) throw p.signal.reason ?? Object.assign(new Error('Sub-agent aborted'), { name: 'AbortError' });
    p.emitProgress(`Sub-agent running ${call.name}`, { subagentId: p.subId, childNodeId: p.childNodeId, toolName: call.name });
    p.emitTurn('tool_start', { args: call.arguments }, call.name);
    const fp = fingerprintToolCall(call);
    try {
      const res = await p.executeTool(p.toolCtx, call);
      if (res.editedFile) p.editedFiles.add(res.editedFile);
      if (res.diffText) { const d = p.scrub(res.diffText); p.emitTurn('tool_diff', { filePath: res.editedFile, diffText: d }, call.name); p.pushStep({ kind: 'diff', toolName: call.name, filePath: res.editedFile, diffText: d, text: res.editedFile ?? call.name }); }
      const out = p.scrub(res.output);
      const ok = !/^Error(?:\s*\[|:)/i.test(out.trimStart()) && !/"ok"\s*:\s*false/.test(out);
      if (ok) p.loopDetector?.recordSuccess({ toolName: call.name, fingerprint: fp, resultHash: hashToolResult(out) });
      else {
        const cls = classifyToolError(call.name, out, p.toolCtx.mode);
        p.loopDetector?.recordFailure({ toolName: call.name, fingerprint: fp, errorCode: cls.code, errorClass: cls.class, message: out.slice(0, 200), resultHash: hashToolResult(out) });
      }
      p.emitTurn('tool_result', { output: out.slice(0, 600), ok }, call.name);
      p.pushStep({ kind: 'tool', toolName: call.name, filePath: res.editedFile, text: out.slice(0, 400), ok });
      p.messages.push({ role: 'tool', toolCallId: call.id, toolName: call.name, content: res.output });
      const imgs = (res as { imageAttachments?: typeof stepImages }).imageAttachments;
      if (imgs?.length) for (const img of imgs) if (stepImages.length < 4) stepImages.push(img);
    } catch (err) {
      if (p.signal.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
      const rawMsg = p.scrub(err instanceof Error ? err.message : String(err));
      const cls = classifyToolError(call.name, rawMsg, p.toolCtx.mode);
      const attempt = p.loopDetector ? p.loopDetector.recordFailure({ toolName: call.name, fingerprint: fp, errorCode: cls.code, errorClass: cls.class, message: rawMsg, resultHash: hashToolResult(rawMsg) }).attempt : 1;
      const formatted = formatStructuredToolError({ toolName: call.name, rawError: rawMsg, attempt, mode: p.toolCtx.mode });
      p.emitTurn('tool_result', { output: formatted.wireText, ok: false }, call.name);
      p.pushStep({ kind: 'tool', toolName: call.name, text: formatted.wireText.slice(0, 400), ok: false });
      p.messages.push({ role: 'tool', toolCallId: call.id, toolName: call.name, content: formatted.wireText });
    }
  }
  if (stepImages.length > 0) {
    p.messages.push({ role: 'user', content: `[Visual tool output: ${stepImages.map((i) => i.name).join(', ')}]`, attachments: stepImages });
  }
}

/** Persists a sub-agent usage ledger row when workspace project metering is active. */
export function recordSubAgentUsage(p: { parentTarget: SubAgentDelegationParams['parentTarget']; rt: SubAgentDelegationParams['rt']; childNodeId?: string; apiKeyId: string | null; activeProvider: ProviderId; requestedModelId: string; childRole: AgentRole; usageAcc: TurnUsageAccumulator; uSum: ReturnType<typeof computeTurnUsageSummary>; completedAt: string; t0: number; wasDeadEnd: boolean }): void {
  if (!p.parentTarget.projectId || !p.rt?.usageRepo || p.uSum.totalTokens <= 0) return;
  p.rt.usageRepo.recordUsage({ id: `use-sub-${randomUUID().slice(0, 12)}`, timestamp: p.completedAt, dateDay: p.completedAt.slice(0, 10), dateMonth: p.completedAt.slice(0, 7), projectId: p.parentTarget.projectId, conversationNodeId: p.parentTarget.nodeId ?? p.childNodeId, apiKeyId: p.apiKeyId, provider: p.activeProvider, requestedModelId: p.requestedModelId, modelId: p.uSum.resolvedModel, providerGenerationId: p.usageAcc.lastGenerationId ?? null, wasModelSwapped: p.uSum.resolvedModel !== p.requestedModelId, role: p.childRole, inputTokens: p.usageAcc.inTok, outputTokens: p.usageAcc.outTok, cachedReadTokens: p.usageAcc.cRead, cachedWriteTokens: p.usageAcc.cWrite, reasoningTokens: p.usageAcc.rTok, totalTokens: p.uSum.totalTokens, inputCostUsd: p.uSum.inputCostUsd, outputCostUsd: p.uSum.outputCostUsd, cacheDiscountUsd: Math.round((p.usageAcc.cacheDiscountUsd ?? 0) * 1e10) / 1e10, costUsd: p.uSum.costUsd, latencyMs: resolveAvgLlmLatencyMs(p.usageAcc, Date.now() - p.t0), wasDeadEnd: p.wasDeadEnd });
}

function backfillSubAgentSpans(rt: SubAgentDelegationParams['rt'], isTemporary: boolean | undefined, turnId: string | undefined, uSum: ReturnType<typeof computeTurnUsageSummary>, usageAcc: TurnUsageAccumulator): void {
  if (!rt?.provRepo || isTemporary || !turnId || uSum.costUsd < 0) return;
  const upstreamProvider = (usageAcc as TurnUsageAccumulator & { upstreamProvider?: string | null }).upstreamProvider ?? null;
  rt.provRepo.backfillTurnSpanMetadata(turnId, { totalCostUsd: uSum.costUsd, resolvedModelId: uSum.resolvedModel, upstreamProvider });
}

/** Finalizes a successful sub-agent run (usage, turn outcome, DAG status, progress event, return payload). */
export function finalizeSubAgentSuccess(p: { parentTarget: SubAgentDelegationParams['parentTarget']; rt: SubAgentDelegationParams['rt']; turnStore?: TurnStore; assistantTurnId?: string; provTurnId?: string; childNodeId?: string; subId: string; subCkptId: string; childRole: AgentRole; activeProvider: ProviderId; requestedModelId: string; resolvedApiKeyId: string | null; resolvedIsFreeTier: boolean; customCatalog?: Record<string, ModelPricing>; usageAcc: TurnUsageAccumulator; summary: string; reasoningText: string; editedFiles: Set<string>; stepsExecuted: number; t0: number; emitProgress: SubAgentDelegationParams['emitProgress'] }): Record<string, unknown> {
  const fallbackSummary = p.editedFiles.size > 0
    ? `Completed ${p.stepsExecuted} step(s). Edited files: ${[...p.editedFiles].join(', ')}.`
    : `Completed ${p.stepsExecuted} step(s) without a text summary.`;
  const uSum = computeTurnUsageSummary(p.usageAcc, { provider: p.activeProvider, apiKeyId: p.resolvedApiKeyId, isFreeTier: p.resolvedIsFreeTier, customCatalog: p.customCatalog }), completedAt = new Date().toISOString(), finalSummary = p.summary.trim() || fallbackSummary;
  recordSubAgentUsage({ parentTarget: p.parentTarget, rt: p.rt, childNodeId: p.childNodeId, apiKeyId: p.resolvedApiKeyId, activeProvider: p.activeProvider, requestedModelId: p.requestedModelId, childRole: p.childRole, usageAcc: p.usageAcc, uSum, completedAt, t0: p.t0, wasDeadEnd: false });
  backfillSubAgentSpans(p.rt, p.parentTarget.isTemporary, p.provTurnId ?? p.assistantTurnId ?? p.subId, uSum, p.usageAcc);
  if (p.turnStore && p.assistantTurnId) p.turnStore.updateTurnOutcome(p.assistantTurnId, { status: 'COMPLETED', modelId: uSum.resolvedModel, content: finalSummary, reasoningText: p.reasoningText || undefined, inputTokens: uSum.promptTokens, outputTokens: uSum.completionTokens, inputCostUsd: uSum.inputCostUsd, outputCostUsd: uSum.outputCostUsd, costUsd: uSum.costUsd, totalTokens: uSum.totalTokens, completedAt });
  if (p.childNodeId) p.rt?.dagRepo?.updateNodeStatus(p.childNodeId, 'COMPLETED');
  p.emitProgress(`Sub-agent (${p.childRole}) completed`, { status: 'COMPLETED', subagentId: p.subId, childNodeId: p.childNodeId, role: p.childRole, provider: p.activeProvider, modelId: uSum.resolvedModel, checkpointId: p.subCkptId, editedFiles: [...p.editedFiles], summary: finalSummary, reasoningText: p.reasoningText, removedFromGraph: Boolean(p.childNodeId) });
  return { ok: true, status: 'COMPLETED', subagentId: p.subId, childNodeId: p.childNodeId, checkpointId: p.subCkptId, provider: p.activeProvider, modelId: uSum.resolvedModel, role: p.childRole, editedFiles: [...p.editedFiles], stepsExecuted: p.stepsExecuted, totalTokens: uSum.totalTokens, costUsd: uSum.costUsd, summary: finalSummary, reasoningText: p.reasoningText };
}

/** Finalizes an aborted or failed sub-agent run and returns the failure result object. */
export function finalizeSubAgentFailure(p: { err: unknown; signal: AbortSignal; parentTarget: SubAgentDelegationParams['parentTarget']; rt: SubAgentDelegationParams['rt']; turnStore?: TurnStore; assistantTurnId?: string; provTurnId?: string; childNodeId?: string; subId: string; subCkptId: string; childRole: AgentRole; activeProvider: ProviderId; activeModelId: string; requestedModelId: string; resolvedApiKeyId: string | null; resolvedIsFreeTier: boolean; customCatalog?: Record<string, ModelPricing>; usageAcc: TurnUsageAccumulator; summary: string; reasoningText: string; editedFiles: Set<string>; t0: number; emitProgress: SubAgentDelegationParams['emitProgress'] }): Record<string, unknown> {
  const aborted = p.signal.aborted || (p.err instanceof Error && p.err.name === 'AbortError'), status = aborted ? 'ABORTED' : 'FAILED', error = p.err instanceof Error ? p.err.message : String(p.err), completedAt = new Date().toISOString();
  const uSum = hasRecordedUsage(p.usageAcc) ? computeTurnUsageSummary(p.usageAcc, { provider: p.activeProvider, apiKeyId: p.resolvedApiKeyId, isFreeTier: p.resolvedIsFreeTier, customCatalog: p.customCatalog }) : null;
  if (uSum) {
    recordSubAgentUsage({ parentTarget: p.parentTarget, rt: p.rt, childNodeId: p.childNodeId, apiKeyId: p.resolvedApiKeyId, activeProvider: p.activeProvider, requestedModelId: p.requestedModelId, childRole: p.childRole, usageAcc: p.usageAcc, uSum, completedAt, t0: p.t0, wasDeadEnd: true });
    backfillSubAgentSpans(p.rt, p.parentTarget.isTemporary, p.provTurnId ?? p.assistantTurnId ?? p.subId, uSum, p.usageAcc);
  }
  const uPatch = uSum ? { modelId: uSum.resolvedModel, inputTokens: uSum.promptTokens, outputTokens: uSum.completionTokens, inputCostUsd: uSum.inputCostUsd, outputCostUsd: uSum.outputCostUsd, costUsd: uSum.costUsd, totalTokens: uSum.totalTokens } : {};
  if (p.turnStore && p.assistantTurnId) p.turnStore.updateTurnOutcome(p.assistantTurnId, { status, content: p.summary.trim() || error, reasoningText: p.reasoningText || undefined, ...uPatch, completedAt });
  if (p.childNodeId) p.rt?.dagRepo?.updateNodeStatus(p.childNodeId, status as ConversationNodeStatus);
  p.emitProgress(`Sub-agent (${p.childRole}) ${status.toLowerCase()}`, { status, subagentId: p.subId, childNodeId: p.childNodeId, role: p.childRole, provider: p.activeProvider, modelId: p.usageAcc.resolvedModel, checkpointId: p.subCkptId, editedFiles: [...p.editedFiles], summary: p.summary.trim(), reasoningText: p.reasoningText, error, removedFromGraph: Boolean(p.childNodeId) });
  return { ok: false, status, subagentId: p.subId, childNodeId: p.childNodeId, checkpointId: p.subCkptId, error, provider: p.activeProvider, modelId: p.activeModelId, role: p.childRole, editedFiles: [...p.editedFiles] };
}
