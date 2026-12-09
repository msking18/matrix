/** @fileoverview Async SSE agent turn orchestrator for Project DAG & Impromptu chats. */
import { randomUUID } from 'node:crypto';
import type { NormalizedToolCall, NormalizedToolDefinition, ProviderId, ThinkingLevel } from '../../../../../packages/shared-types/src/index.ts';
import type { ApiKeysRepository, DagRepository, ProvenanceRepository, TurnsRepository, UsageLedgerRepository, WorkspaceTasksRepository } from '../../../../../packages/storage/src/index.ts';
import { DlpSecretFirewall, VaultEnclave } from '../../../../../packages/security-vault/src/index.ts';
import type { FetchLike } from '../../../../../packages/llm-gateway/src/index.ts';
import type { PersistedTurnView, StartTurnInput, StartTurnResult, TurnStreamEvent } from '../../ipc/harness-contracts.ts';
import type { CustomizationsScanner } from '../customizations/customizations-scanner.ts';
import type { GlobalRegistryService } from '../registry/global-registry-service.ts';
import type { McpRegistryService } from '../customizations/mcp-registry-service.ts';
import type { SkillsManagerService } from '../customizations/skills-manager-service.ts';
import type { TurnExecutionService } from './turn-execution-service.ts';
import { createProjectTurnStore } from './turn-store.ts';
import { executeAgentTool, getModeToolDefinitions, type ToolExecContext } from './agent-tools-executor.ts';
import { buildAgentMessages, runFallbackTurnStream } from './agent-turn-fallback.ts';
import type { OrchestrationSettingsView } from '../subagents/subagent-runner.ts';
import type { SubAgentCompletionEvent, SubAgentManager } from '../subagents/subagent-manager.ts';
import { buildSubAgentToolHooks } from '../subagents/turn-subagent-wiring.helper.ts';
import { ToolApprovalBroker } from './tool-approval-broker.ts'; import type { BackgroundTaskManager } from './background-task-manager.ts';
import type { SwarmArtifactStore } from '../swarm/swarm-artifact-store.ts'; import type { SwarmIpcMailbox } from '../swarm/swarm-ipc-mailbox.ts'; import type { SwarmOrchestrator } from '../swarm/swarm-orchestrator.ts'; import type { SwarmWorktreeCoordinator } from '../swarm/swarm-worktree-coordinator.ts';
import type { WorkspaceSettings } from '../workspace/workspace-settings-store.ts';
import type { SubAgentCompletionReceipt } from '../subagents/subagent-completion.helper.ts';
import { createToolAuthorizer, enqueueSubAgentContinuations, ensureStepSeparator, isClarificationGateResponse, NodeContinuationQueue, resolveRunnerAdapter } from './turn-runner-helpers.ts';
import { createImpromptuToolAuthorizer } from './impromptu-workspace.helper.ts';
import { createTurnStreamEmitter } from './stream-event-emitter.ts';
import { resolveProactiveHistoryCharLimit } from './prompt-budget.ts';
import { applySmallWindowCompaction, buildStepWireMessages } from './context-compactor.helper.ts';
import { addUsageSample, createUsageAccumulator } from './turn-usage-recorder.ts';
import { buildTurnAttachmentMeta, persistTurnAttachments, validateHarnessAttachments } from './attachment-storage.helper.ts';
import { executeTurnToolCalls, finalizeTurnFailure, finalizeTurnSuccess, maybePauseForConfidenceGate, resolveTurnTarget, runTurnPostLoopWrapUp, scrubObj, tryRecoverStreamError, type RunChannel, type TargetBinding } from './turn-finalizer.helper.ts';
import type { DaemonEventBus } from '../daemon/daemon-event-bus.ts';
import { ChatWorktreeService } from '../workspace/chat-worktree-service.ts';
import { FileLeaseGuard } from './file-lease-guard.ts';
import { drainSteersIntoMessages, handleBusyScopeStart, maybeInjectMidTurnSteers, resolveActiveScopeKey, RunQueueManager } from './run-queue.helper.ts';
import { buildSessionEagerMcpTools, type SessionEagerMcpTools } from './mcp-eager-tools.helper.ts';
import { injectMidTurnTaskEdits, loadScopeTasks, reconcileTurnTasksOnEnd, TaskMutationTracker } from './turn-tasks-sync.helper.ts';
import { runOrchestratorPlanPass } from './orchestrator-planner.helper.ts';

export interface ActiveWorkspaceRunnerView {
  workspaceId?: string; workspaceDir: string; projectId: string; dagRepo: DagRepository; dagLifecycle?: { deleteNode(id: string, cascade?: boolean): unknown }; turnsRepo: TurnsRepository; tasksRepo?: WorkspaceTasksRepository; usageRepo: UsageLedgerRepository; provRepo: ProvenanceRepository; keysRepo: ApiKeysRepository; enclave: VaultEnclave; dlpFirewall: DlpSecretFirewall; turnService: TurnExecutionService; scanner: CustomizationsScanner; skillsManager: SkillsManagerService; mcpRegistry: McpRegistryService; subagentManager?: SubAgentManager; backgroundTaskManager?: BackgroundTaskManager;
  swarmOrchestrator?: SwarmOrchestrator; swarmMailbox?: SwarmIpcMailbox; swarmArtifactStore?: SwarmArtifactStore; swarmWorktreeCoordinator?: SwarmWorktreeCoordinator;
  getWorkspaceSettings?: () => WorkspaceSettings; getSettings?: () => OrchestrationSettingsView & { confidenceGateEnabled: boolean; confidenceThresholdPct: number; sandboxMode: string; maxAgentSteps?: number; localRuntimeUrls?: Record<string, string> }; isTemporaryNode?: (nodeId: string) => boolean; getHandoffUpdatedAt?: (nodeId: string) => string | undefined;
}
export interface AgentTurnRunnerDeps { globalRegistry: GlobalRegistryService; getActiveWorkspace: () => ActiveWorkspaceRunnerView | null; getWorkspaceById?: (workspaceId?: string) => ActiveWorkspaceRunnerView | null; getAllWorkspaces?: () => ActiveWorkspaceRunnerView[]; approvalBroker?: ToolApprovalBroker; eventBus?: DaemonEventBus; fileLeaseGuard?: FileLeaseGuard; taskMutationTracker?: TaskMutationTracker; mcpRegistry?: McpRegistryService; scanner?: CustomizationsScanner; skillsManager?: SkillsManagerService; dlpFirewall?: DlpSecretFirewall; fetchFn?: FetchLike; ollamaBaseUrl?: string; }
export type RunEventListener = (event: TurnStreamEvent) => void;
const MAX_STEPS = 25, FALLBACK_DLP = new DlpSecretFirewall();

/** Coordinates non-blocking SSE agent runs, tool execution loops, approvals, and sub-agent continuations. */
export class AgentTurnRunner {
  private readonly deps: AgentTurnRunnerDeps; private readonly approvalBroker: ToolApprovalBroker; private readonly fileLeaseGuard: FileLeaseGuard;
  private readonly runs = new Map<string, RunChannel>(); private readonly activeRunByScope = new Map<string, string>();
  private readonly nodeListeners = new Map<string, Set<(evt: Record<string, unknown>) => void>>();
  private readonly continuationQueue = new NodeContinuationQueue(); private readonly wiredManagers = new WeakSet<SubAgentManager>(); private readonly subagentManagers = new Set<SubAgentManager>();
  private readonly runQueue = new RunQueueManager(); private readonly worktreeService = new ChatWorktreeService(); private readonly sessionEagerToolsByScope = new Map<string, SessionEagerMcpTools>(); private readonly taskMutationTracker: TaskMutationTracker;
  constructor(deps: AgentTurnRunnerDeps) { this.deps = deps; this.approvalBroker = deps.approvalBroker ?? new ToolApprovalBroker(deps.eventBus); this.fileLeaseGuard = deps.fileLeaseGuard ?? new FileLeaseGuard(this.approvalBroker, deps.eventBus); this.taskMutationTracker = deps.taskMutationTracker ?? new TaskMutationTracker(); }
  subscribeNodeEvents(nodeId: string, listener: (evt: Record<string, unknown>) => void): () => void { const set = this.nodeListeners.get(nodeId) ?? new Set(); set.add(listener); this.nodeListeners.set(nodeId, set); return () => { set.delete(listener); if (set.size === 0) this.nodeListeners.delete(nodeId); }; }
  private emitNodeEvent(nodeId: string, evt: Record<string, unknown>): void { for (const fn of this.nodeListeners.get(nodeId) ?? []) fn(evt); }
  private ensureCompletionSubscription(ws: ActiveWorkspaceRunnerView | null): void {
    const mgr = ws?.subagentManager; if (!mgr) return;
    this.subagentManagers.add(mgr); if (this.wiredManagers.has(mgr)) return;
    this.wiredManagers.add(mgr);
    mgr.onCompletion((evt: SubAgentCompletionEvent) => enqueueSubAgentContinuations({ evt, queue: this.continuationQueue, getWs: (wsId?: string) => (wsId && this.deps.getWorkspaceById ? this.deps.getWorkspaceById(wsId) : this.deps.getActiveWorkspace()), createStore: createProjectTurnStore, startTurn: (i) => this.startTurn(i), awaitRun: (id) => this.runs.get(id)?.donePromise, getActiveRunId: (k) => this.getActiveRunId(k), emitNodeEvent: (nid, p) => this.emitNodeEvent(nid, p) }));
  }
  /** Validates input/attachments, checks Step 0 Confidence Gate, persists turns, and starts async streaming. */
  async startTurn(input: StartTurnInput & { thinkingLevel?: ThinkingLevel }): Promise<StartTurnResult & { userTurnId?: string; userTurnIndex?: number; assistantTurnId?: string }> {
    const prompt = input.prompt?.trim() ?? ''; if (!prompt) throw new Error('Prompt must be a non-empty string.');
    validateHarnessAttachments(input.attachments);
    const target = resolveTurnTarget(this.deps, input), settings = target.ws?.getSettings?.(), wsSettings = target.ws?.getWorkspaceSettings?.();
    const activeRunId = this.getActiveRunId(target.scopeKey);
    if (activeRunId) return handleBusyScopeStart({ activeRunId, scopeKey: target.scopeKey, input, prompt, runQueue: this.runQueue });
    this.ensureCompletionSubscription(target.ws);
    const gateEnabled = input.disableConfidenceGate ? false : (wsSettings?.confidenceGateOverride?.enabled ?? settings?.confidenceGateEnabled ?? true);
    const gateThreshold = wsSettings?.confidenceGateOverride?.thresholdPct ?? settings?.confidenceThresholdPct ?? 95;
    const scopeId = input.mode === 'project' ? (target.node?.id ?? input.nodeId ?? 'node') : (input.conversationId ?? 'impromptu');
    const persisted = persistTurnAttachments({ mode: input.mode, workspaceDir: target.ws?.workspaceDir, globalDbPath: this.deps.globalRegistry.dbPath, scopeId, attachments: input.attachments });
    const runInput = persisted.hydrated.length ? { ...input, attachments: persisted.hydrated } : input;
    const attMeta = buildTurnAttachmentMeta(runInput, persisted.meta);
    const paused = maybePauseForConfidenceGate({ input: runInput, prompt, target, gateEnabled, gateThreshold, attMeta });
    if (paused) {
      try { reconcileTurnTasksOnEnd({ mode: input.mode, ws: target.ws, workspaceId: target.workspaceId, impromptuTasks: this.deps.globalRegistry.impromptu.tasks, projectId: target.ws?.projectId, nodeId: target.node?.id, conversationId: target.conversationId, scopeKey: target.scopeKey, eventBus: this.deps.eventBus }); } catch { /* best-effort task reconcile */ }
      return paused;
    }
    const runId = randomUUID(), ckptId = input.mode === 'project' ? `ckpt-${randomUUID().slice(0, 12)}` : undefined, history = target.turnStore.getTranscript();
    const userTurn = target.turnStore.createTurn({ role: 'user', status: 'COMPLETED', provider: target.provider, modelId: target.modelId, content: prompt, attachments: attMeta, skills: input.skillNames, mcpTools: input.mcpServerIds });
    const assistantTurn = target.turnStore.createTurn({ role: 'assistant', status: 'STREAMING', provider: target.provider, modelId: target.modelId, content: '', reasoningText: '', skills: input.skillNames, mcpTools: input.mcpServerIds, checkpointId: ckptId });
    if (target.node && target.ws && !target.isTemporary) target.ws.dagRepo.updateNodeStatus(target.node.id, 'RUNNING', { activeProvider: target.provider, activeModelId: target.modelId });
    let resolveDone!: () => void;
    const channel: RunChannel = { controller: new AbortController(), replay: [], subscribers: new Set(), done: false, donePromise: new Promise<void>((r) => { resolveDone = r; }), resolveDone, ws: target.ws };
    this.runs.set(runId, channel); this.activeRunByScope.set(target.scopeKey, runId);
    void this.executeAsync(runId, assistantTurn.id, ckptId, runInput, target, history, channel, { enabled: gateEnabled, thresholdPct: gateThreshold }, wsSettings ?? null);
    return { status: 'STARTED', runId, turnId: assistantTurn.id, userTurnId: userTurn.id, userTurnIndex: userTurn.turnIndex, assistantTurnId: assistantTurn.id, ...(ckptId ? { checkpointId: ckptId } : {}) };
  }
  subscribe(runId: string, listener: RunEventListener): (() => void) | null { const ch = this.runs.get(runId); if (!ch) return null; for (const evt of ch.replay) listener(evt); if (ch.done) return () => undefined; ch.subscribers.add(listener); return () => { ch.subscribers.delete(listener); }; }
  getActiveRunId(scopeKey: string): string | undefined { const key = resolveActiveScopeKey(this.activeRunByScope, scopeKey); const id = key ? this.activeRunByScope.get(key) : undefined, ch = id ? this.runs.get(id) : undefined; return ch && !ch.done ? id : undefined; }
  getActiveTurnCount(workspaceId?: string): number { let n = 0; for (const ch of this.runs.values()) if (!ch.done && (!workspaceId || ch.ws?.workspaceId === workspaceId)) n += 1; return n; }
  abortRun(runId: string): boolean { const ch = this.runs.get(runId); if (!ch || ch.done) return false; for (const [sk, id] of this.activeRunByScope) if (id === runId) { this.runQueue.clearScope(sk); if (sk.startsWith('project:')) { const nid = sk.indexOf(':', 8) >= 0 ? sk.slice(sk.lastIndexOf(':') + 1) : sk.slice(8); this.continuationQueue.clearNode(nid); const ws = ch.ws ?? this.deps.getActiveWorkspace(); void ws?.subagentManager?.cancelForParent(nid); ws?.backgroundTaskManager?.killForNode?.(nid); } } this.runQueue.drainSteers(runId); ch.controller.abort(Object.assign(new Error('Run aborted by user.'), { name: 'AbortError' })); return true; }
  async abortAndAwaitScope(scopeKey: string): Promise<boolean> { const key = resolveActiveScopeKey(this.activeRunByScope, scopeKey); const runId = key ? this.activeRunByScope.get(key) : undefined, ch = runId ? this.runs.get(runId) : undefined; if (!runId || !ch || ch.done) return false; this.abortRun(runId); await Promise.race([ch.donePromise, new Promise<void>((r) => setTimeout(r, 2500))]); return true; }
  abortAll(): void {
    this.approvalBroker.rejectAll();
    const mgrs = new Set<SubAgentManager>(this.subagentManagers);
    const actWs = this.deps.getActiveWorkspace();
    if (actWs?.subagentManager) mgrs.add(actWs.subagentManager);
    actWs?.backgroundTaskManager?.killAll?.();
    for (const ws of this.deps.getAllWorkspaces?.() ?? []) { if (ws.subagentManager) mgrs.add(ws.subagentManager); ws.backgroundTaskManager?.killAll?.(); }
    for (const ch of this.runs.values()) { if (ch.ws?.subagentManager) mgrs.add(ch.ws.subagentManager); ch.ws?.backgroundTaskManager?.killAll?.(); }
    for (const mgr of mgrs) mgr.abortAll();
    for (const [id, ch] of this.runs.entries()) { if (ch.cleanupTimer) clearTimeout(ch.cleanupTimer); if (!ch.done) this.abortRun(id); }
  }
  async sendSubAgentMessage(subagentId: string, prompt: string) { const ws = this.deps.getActiveWorkspace(); if (!ws?.subagentManager) throw new Error('Sub-agent manager unavailable.'); return ws.subagentManager.sendMessage(subagentId, prompt, { projectId: ws.projectId, rt: ws, settings: ws.getSettings?.(), emitProgress: () => undefined, resolveAdapter: (p) => this.resolveAdapter(p, ws), executeTool: executeAgentTool }); }
  private resolveAdapter(provider: ProviderId, ws: ActiveWorkspaceRunnerView | null, activeApiKeyId?: string | null) { return resolveRunnerAdapter({ provider, keysRepo: ws?.keysRepo ?? this.deps.globalRegistry.vault.keysRepo, enclave: ws?.enclave ?? this.deps.globalRegistry.vault.enclave, localRuntimeUrls: (ws?.getSettings?.() ?? this.deps.globalRegistry.settings.getGlobalSettings()).localRuntimeUrls, ollamaBaseUrl: this.deps.ollamaBaseUrl, fetchFn: this.deps.fetchFn, activeApiKeyId }); }

  private async executeAsync(runId: string, turnId: string, ckptId: string | undefined, input: StartTurnInput & { thinkingLevel?: ThinkingLevel }, target: TargetBinding, history: PersistedTurnView[], ch: RunChannel, confidenceGate: { enabled: boolean; thresholdPct: number }, workspaceSettings: WorkspaceSettings | null): Promise<void> {
    const dlp = target.ws?.dlpFirewall ?? this.deps.dlpFirewall ?? this.deps.globalRegistry.vault.dlpFirewall ?? FALLBACK_DLP, scanner = target.ws?.scanner ?? this.deps.scanner, mcpRegistry = target.ws?.mcpRegistry ?? this.deps.mcpRegistry;
    let fullContent = '', fullReasoning = '', pausedGate = false, resolvedApiKeyId: string | null = null, resolvedIsFreeTier = false, succeeded = false, reconciled = false; const usageAcc = createUsageAccumulator(target.modelId);
    const { emit, flush: flushStream } = createTurnStreamEmitter({ runId, turnId, turnStore: target.turnStore, replay: ch.replay, subscribers: ch.subscribers }), t0 = Date.now(), sig = ch.controller.signal;
    const publishTurnBus = (topic: 'turn.started' | 'turn.completed' | 'turn.failed') => this.deps.eventBus?.publish({ topic, source: 'agent-turn-runner', ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}), payload: { runId, turnId, mode: input.mode, nodeId: target.node?.id, scopeKey: target.scopeKey } });
    const reconcileNow = () => { if (reconciled) return; reconciled = true; try { reconcileTurnTasksOnEnd({ mode: input.mode, ws: target.ws, workspaceId: target.workspaceId, impromptuTasks: this.deps.globalRegistry.impromptu.tasks, projectId: target.ws?.projectId, nodeId: target.node?.id, conversationId: target.conversationId, scopeKey: target.scopeKey, eventBus: this.deps.eventBus, emit }); } catch { /* best-effort task reconcile */ } };
    try {
      emit('turn_started', { runId, turnId, mode: input.mode, provider: target.provider, modelId: target.modelId, ...(ckptId ? { checkpointId: ckptId } : {}) });
      publishTurnBus('turn.started');
      if (sig.aborted) throw sig.reason ?? new Error('AbortError');
      const { adapter, apiKeyId, isFreeTier, fallbackReason } = await this.resolveAdapter(target.provider, target.ws, target.node?.activeApiKeyId);
      resolvedApiKeyId = apiKeyId; resolvedIsFreeTier = Boolean(isFreeTier);
      const settings = target.ws?.getSettings?.() ?? this.deps.globalRegistry.settings.getGlobalSettings(), maxSteps = Math.max(1, Math.min(100, Number(settings?.maxAgentSteps ?? MAX_STEPS)));
      const discModel = (target.ws?.keysRepo ?? this.deps.globalRegistry.vault.keysRepo).listDiscoveredModels({ provider: target.provider }).find((m) => m.modelId === target.modelId), disc = discModel?.defaultThinkingLevel;
      const thinkingLevel: ThinkingLevel = input.thinkingLevel ?? (disc && disc !== 'auto' ? disc : undefined) ?? settings?.modelThinkingDefaults?.[`${target.provider}::${target.modelId}`] ?? settings?.orchestration?.orchestrator?.thinkingLevel ?? disc ?? 'auto';
      let warningCode: string | undefined;
      if (adapter?.chatStream && !fallbackReason) {
        const toolsEnabled = discModel?.supportsTools !== false;
        const includeBuiltinMemory = (settings?.memoryBackend ?? 'builtin') === 'builtin';
        let eager = this.sessionEagerToolsByScope.get(target.scopeKey);
        if (toolsEnabled && !eager) { eager = buildSessionEagerMcpTools(mcpRegistry, workspaceSettings); this.sessionEagerToolsByScope.set(target.scopeKey, eager); }
        let activeTools: NormalizedToolDefinition[] | undefined = toolsEnabled ? [...getModeToolDefinitions(input.mode, { includeBuiltinMemory }), ...(eager?.tools ?? [])] : undefined;
        const impromptuDir = input.mode === 'impromptu' && target.conversationId ? (this.deps.globalRegistry.impromptu.get(target.conversationId)?.workingDir || this.deps.globalRegistry.impromptu.getDefaultTempDir(target.conversationId)) : undefined;
        const execDirs = target.ws?.workspaceDir ? this.worktreeService.resolveExecutionDirs(target.ws.workspaceDir, input.mode === 'project' ? target.node?.isolatedWorkspacePath : undefined) : { fsWorkingDir: undefined, memoryWorkspaceDir: undefined };
        const effectiveWsId = target.workspaceId ?? target.ws?.workspaceId;
        const readTasks = () => loadScopeTasks({ mode: input.mode, ws: target.ws, impromptuTasks: this.deps.globalRegistry.impromptu.tasks, projectId: target.ws?.projectId, nodeId: target.node?.id, conversationId: target.conversationId });
        const activeTasks = readTasks(); this.taskMutationTracker.consumeUserEdits(target.scopeKey);
        const msgDeps = { workspaceDir: execDirs.fsWorkingDir, scanner, skillsManager: target.ws?.skillsManager ?? this.deps.skillsManager, mcpRegistry, toolsEnabled: Boolean(activeTools?.length), includeBuiltinMemory, confidenceGate, workspaceSettings, impromptuWorkingDir: impromptuDir, priorBranchContext: target.node?.cognitiveHandoffMd, priorBranchUpdatedAt: target.node?.id ? target.ws?.getHandoffUpdatedAt?.(target.node.id) : undefined, maxHistoryChars: resolveProactiveHistoryCharLimit({ provider: target.provider, isFreeTier: resolvedIsFreeTier }), activeTasks };
        const messages = applySmallWindowCompaction(buildAgentMessages(input, history, msgDeps), { contextWindow: discModel?.contextWindow, modelId: target.modelId, title: target.title, prompt: input.prompt });
        const emitStatus = (p: Record<string, unknown>) => emit('status', p);
        const authorizeTool = input.mode === 'impromptu' && target.conversationId ? createImpromptuToolAuthorizer({ runId, conversationId: target.conversationId, workspaceId: effectiveWsId, impromptuStore: this.deps.globalRegistry.impromptu, approvalBroker: this.approvalBroker, signal: sig, emitStatus }) : createToolAuthorizer({ runId, nodeId: target.node?.id ?? target.scopeKey, workspaceId: effectiveWsId, workspaceDir: execDirs.fsWorkingDir, getWorkspaceSettings: () => target.ws?.getWorkspaceSettings?.() ?? workspaceSettings, workspaceSettings, approvalBroker: this.approvalBroker, signal: sig, emitStatus });
        const toolCtx: ToolExecContext = { mode: input.mode, workspaceDir: execDirs.fsWorkingDir, memoryWorkspaceDir: execDirs.memoryWorkspaceDir, workspaceId: effectiveWsId, projectId: target.ws?.projectId, nodeId: target.node?.id, conversationId: target.conversationId, runId, turnId, checkpointId: ckptId, provider: target.provider, modelId: target.modelId, apiKeyId, memoryNodeIds: target.node?.memoryNodeIds, attachments: input.attachments, dlpFirewall: dlp, turnService: target.ws?.turnService, backgroundTaskManager: target.ws?.backgroundTaskManager, swarmOrchestrator: input.mode === 'project' ? target.ws?.swarmOrchestrator : undefined, swarmMailbox: input.mode === 'project' ? target.ws?.swarmMailbox : undefined, swarmArtifactStore: input.mode === 'project' ? target.ws?.swarmArtifactStore : undefined, provRepo: target.isTemporary ? undefined : target.ws?.provRepo, dagRepo: target.ws?.dagRepo, turnsRepo: target.ws?.turnsRepo, tasksRepo: target.ws?.tasksRepo, impromptuTasks: this.deps.globalRegistry.impromptu.tasks, eventBus: this.deps.eventBus, scanner, skillsManager: target.ws?.skillsManager ?? this.deps.skillsManager, mcpRegistry, eagerMcpToolMap: eager?.nameMap, fileLeaseGuard: this.fileLeaseGuard, isSharedTree: input.mode === 'project' && !target.node?.isolatedWorkspacePath, getWorkspaceSettings: () => target.ws?.getWorkspaceSettings?.() ?? workspaceSettings, workspaceSettings, emitStatus, authorizeTool, signal: sig, checkpointedShell: new Set<string>(), ...buildSubAgentToolHooks({ ws: target.ws, fsWorkingDir: execDirs.fsWorkingDir, memoryWorkspaceDir: execDirs.memoryWorkspaceDir, parentTarget: { mode: input.mode, workspaceId: effectiveWsId, projectId: target.ws?.projectId, nodeId: target.node?.id, provider: target.provider, modelId: target.modelId, isTemporary: target.isTemporary }, settings, sig, ckptId, workspaceSettings, authorizeTool, scanner, skillsManager: target.ws?.skillsManager ?? this.deps.skillsManager, mcpRegistry, emitProgress: (message, meta) => emit('status', { state: String(meta?.state || 'SUBAGENT_PROGRESS'), message, ...meta }), resolveAdapter: (p) => this.resolveAdapter(p, target.ws), executeTool: executeAgentTool }) };
        await runOrchestratorPlanPass({ input, target, turnId, thinkingLevel, settings, messages, resolveAdapter: (p, ws, k) => this.resolveAdapter(p, ws, k), dlp, sig, emit, globalRegistry: this.deps.globalRegistry });
        let usedSubagent = false, postSubagentText = '', hitStepLimit = false; const receipts: SubAgentCompletionReceipt[] = [];
        for (let step = 0; step < maxSteps; step++) {
          if (sig.aborted) throw sig.reason ?? new Error('AbortError');
          drainSteersIntoMessages(this.runQueue, runId, messages, emit);
          injectMidTurnTaskEdits({ tracker: this.taskMutationTracker, scopeKey: target.scopeKey, messages, tasks: readTasks, emit });
          if (step > 0) { fullContent += ensureStepSeparator(fullContent, (t, p) => emit(t, p), 'assistant_delta'); fullReasoning += ensureStepSeparator(fullReasoning, (t, p) => emit(t, p), 'thought_delta'); }
          let stepText = '', stepReasoning = '', pendingThinking = '';
          const calls: NormalizedToolCall[] = [];
          const thinkingBlocks: Array<{ type: 'thinking'; thinking: string; signature: string } | { type: 'redacted_thinking'; data: string }> = [];
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              for await (const c of adapter.chatStream({ modelId: target.modelId, role: target.role, messages: buildStepWireMessages(messages), tools: activeTools, temperature: settings?.defaultTemperature, maxOutputTokens: settings?.maxOutputTokens, thinkingLevel, cacheKey: target.scopeKey }, apiKeyId, sig)) {
                if (c.type === 'thought') {
                  const rawThought = c.text ?? c.reasoningContent;
                  if (rawThought) { const t = dlp.scrub(rawThought).sanitizedText; if (c.text) pendingThinking += c.text; stepReasoning += t; fullReasoning += t; emit('thought_delta', { text: t }); }
                  if (c.redactedData) thinkingBlocks.push({ type: 'redacted_thinking', data: c.redactedData });
                  else if (c.signature) {
                    const prev = thinkingBlocks.at(-1);
                    if (!c.text && !pendingThinking && prev?.type === 'thinking') prev.signature += c.signature;
                    else { thinkingBlocks.push({ type: 'thinking', thinking: pendingThinking, signature: c.signature }); pendingThinking = ''; }
                  }
                } else if (c.type === 'text' && c.text) { const t = dlp.scrub(c.text).sanitizedText; stepText += t; fullContent += t; if (usedSubagent) postSubagentText += t; emit('assistant_delta', { text: t }); }
                else if (c.type === 'tool_call' && c.toolCall) calls.push(c.toolCall);
                else if (c.type === 'usage' && c.usage) addUsageSample(usageAcc, c.usage);
              }
              break;
            } catch (streamErr) {
              const rec = tryRecoverStreamError({ err: streamErr, attempt, hasOutput: Boolean(stepText || calls.length), input, history, messages, activeTools, msgDeps, emit });
              if (!rec.retry) throw streamErr; activeTools = rec.activeTools; stepReasoning = ''; pendingThinking = ''; thinkingBlocks.length = 0;
            }
          }
          if (step === 0 && confidenceGate.enabled && isClarificationGateResponse(stepText)) { pausedGate = true; break; }
          if (calls.length === 0) { if (maybeInjectMidTurnSteers({ runQueue: this.runQueue, runId, step, maxSteps, stepText, messages, emit })) continue; break; }
          else if (step === maxSteps - 1) hitStepLimit = true;
          messages.push({ role: 'assistant', content: stepText || '', toolCalls: calls, ...(thinkingBlocks.length ? { thinkingBlocks } : {}), ...(stepReasoning ? { reasoningContent: stepReasoning } : {}) });
          if (await executeTurnToolCalls({ calls, toolCtx, target, messages, receipts, dlp, sig, emit })) { usedSubagent = true; postSubagentText = ''; }
        }
        fullContent += await runTurnPostLoopWrapUp({ hitStepLimit, usedSubagent, postSubagentText, pausedGate, fullContent, maxSteps, adapter, apiKeyId, target, messages, receipts, sig, dlp, emit, usageAcc });
      } else {
        const fb = await runFallbackTurnStream({ mode: input.mode, provider: target.provider, modelId: target.modelId, prompt: input.prompt.trim(), reason: fallbackReason ?? 'no active vault key', targetTitle: target.title, isTemporary: target.isTemporary, attachments: input.attachments, skills: input.skillNames, mcpServerIds: input.mcpServerIds, mcpRegistry, signal: sig }, (t, p, tn) => { const clean = scrubObj(dlp, p); if (t === 'thought_delta' && typeof clean.text === 'string') fullReasoning += clean.text; else if (t === 'assistant_delta' && typeof clean.text === 'string') fullContent += clean.text; emit(t, clean, tn); });
        usageAcc.inTok = fb.inputTokens; usageAcc.outTok = fb.outputTokens; warningCode = fb.warningCode; fullContent ||= dlp.scrub(fb.content).sanitizedText; fullReasoning ||= dlp.scrub(fb.reasoningText).sanitizedText;
      }
      reconcileNow();
      finalizeTurnSuccess({ mode: input.mode, turnId, ckptId, target, usageAcc, resolvedApiKeyId, resolvedIsFreeTier, warningCode, pausedGate, fullContent, fullReasoning, t0, customCatalog: settings?.customPricingCatalog, globalRegistry: this.deps.globalRegistry, emit });
      succeeded = true;
    } catch (err) { reconcileNow(); finalizeTurnFailure({ err, sig, mode: input.mode, turnId, target, usageAcc, resolvedApiKeyId, resolvedIsFreeTier, fullContent, fullReasoning, t0, dlp, globalRegistry: this.deps.globalRegistry, emit }); }
    finally { reconcileNow(); this.taskMutationTracker.clearScope(target.scopeKey); flushStream(); this.approvalBroker.rejectForRun(runId); this.fileLeaseGuard.releaseRun(runId); this.runQueue.drainSteers(runId); ch.done = true; ch.subscribers.clear(); if (this.activeRunByScope.get(target.scopeKey) === runId) this.activeRunByScope.delete(target.scopeKey); publishTurnBus(succeeded ? 'turn.completed' : 'turn.failed'); ch.resolveDone(); ch.cleanupTimer = setTimeout(() => this.runs.delete(runId), 300_000); ch.cleanupTimer.unref(); const next = this.runQueue.shiftNext(target.scopeKey); if (next) void this.startTurn(next).catch(() => undefined); }
  }
}
