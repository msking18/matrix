/** @fileoverview Perspective: Full-Viewport Shared Node Harness UI (Project DAG & Quick Chat modes, live SSE stream). */
import { buildHarnessHeader } from '../components/harness/harness-header.js';
import { buildHarnessSideDrawer } from '../components/inspector/harness-side-drawer.js';
import { buildHarnessBrowserPane } from '../components/harness/harness-browser-pane.js';
import { createHarnessTrailController } from '../components/harness/harness-stream-renderer.js';
import { buildHarnessComposer } from '../components/harness/harness-composer.js';
import { buildReadOnlyBanner } from '../components/harness/harness-readonly-bar.js';
import { hydrateTranscriptFolders, mapFolderAttachments } from '../components/harness/harness-composer-chips.js';
import { attachNodeContinuationStream, loadHarnessTarget, openTurnSseStream, resolveModelThinking } from '../components/harness/harness-composer-helpers.js';
import { createSubAgentHarnessBridge } from '../components/harness/harness-subagent-bridge.js';
import { createHarnessTrailNav } from '../components/harness/harness-trail-nav.js';
import { promptArchiveNode, promptDeleteQuickChat, promptDeleteNode } from '../components/modals/confirm-modal.js';
import { openPromoteProjectModal } from '../components/modals/workspace-modals.js';
import { openFileViewerModal } from '../components/modals/file-viewer-modal.js';
import { openUrlActionPopover } from '../components/modals/url-action-popover.js';
import { openTerminalPopupModal } from '../components/modals/terminal-popup-modal.js';
import { pickFolderWithFallback } from '../components/modals/folder-picker-modal.js';
import { formatApiError } from '../components/core/error-formatter.js';
import { createHarnessTaskBar } from '../components/harness/harness-task-bar.js';
import { bindHarnessWindowEvents, extractLastPromptTokensFromTx, handleHarnessSlashCommand, persistThreadPrefs, resolveEffectiveHarnessModel, resolveInitialThreadThinking, subscribeHarnessTaskUpdates, sumTx, userEntry } from './node-harness-helpers.js';
import { inferFallbackContextWindow, inferPricingCliffTokens, renderPendingTurnCard, tryInvokeAutomationSlash } from './node-harness-bindings.helper.js';

const mk = (tag, cls) => Object.assign(document.createElement(tag), cls ? { className: cls } : {});

/** Mounts the full-viewport Shared Node Harness into `container` for Project or Quick Chat mode. */
export async function mountNodeHarnessView(container, ctx) {
  const target = ctx?.state?.harnessTarget;
  const mode = target?.mode === 'project' || target?.mode === 'quick_chat' ? target.mode : null;
  if (!mode || (mode === 'project' && !target.nodeId) || (mode === 'quick_chat' && !target.conversationId)) { await ctx?.switchView?.(mode === 'project' ? 'dag' : 'launchpad'); return; }

  let disposed = false, activeEs = null, nodeEventsEs = null, unsubTasks = null, activeRunId = null, composer = null, subBridge = null, trailNav = null, taskBar = null, queuedPending = false;
  const isStreamingRef = { current: false };
  const stopStream = () => { if (activeEs) { activeEs.close(); activeEs = null; } activeRunId = null; isStreamingRef.current = false; composer?.syncStreaming?.(); };
  const onModelChanged = (ev) => {
    if (disposed) return;
    const d = ev?.detail || {}, ht = ctx?.state?.harnessTarget;
    const sameTarget = !ht || (ht.mode === mode && (mode === 'project' ? ht.nodeId === node?.id : ht.conversationId === conv?.id));
    if (sameTarget && d.provider && d.modelId) { curProvider = d.provider; curModelId = d.modelId; syncHeaderModel(); }
    const th = resolveModelThinking(ctx, d.provider || curProvider, d.modelId || curModelId);
    composer?.syncThinking?.(d.supportsThinking ?? th.supportsThinking, d.thinkingLevel ?? th.thinkingLevel, d.provider || curProvider, d.modelId || curModelId);
    ctx?.state?.syncHarnessContext?.();
  };
  const onOrchestrateChanged = (ev) => { if (disposed || subagentRun) return; curOrchestrate = Boolean(ev?.detail?.orchestrateEnabled); syncHeaderModel(); syncComposerContext(); };
  const onOrchestrationChanged = () => { if (disposed || subagentRun) return; syncHeaderModel(); syncComposerContext(); };
  const unbindWinEvents = bindHarnessWindowEvents({ onModelChanged, onOrchestrateChanged, onOrchestrationChanged });
  if (ctx?.state) ctx.state.activeHarnessCleanup = () => {
    disposed = true; stopStream(); nodeEventsEs?.close(); nodeEventsEs = null; unsubTasks?.(); unsubTasks = null;
    trailNav?.dispose?.(); subBridge?.dispose?.(); taskBar?.dispose?.(); composer?.dispose?.(); drawer?.dispose?.(); unbindWinEvents();
    if (ctx?.state) {
      ctx.state.syncHarnessModel = null;
      ctx.state.syncHarnessContext = null;
      ctx.state.persistChatOrchestration = null;
      ctx.state.orchestration = ctx.state.settings?.orchestration || null;
    }
  };

  let node = null, groups = [], conv = null, handoffMd = '', transcript = [], subagentRun = null, initialRunId;
  try { ({ node, groups, conv, handoffMd, transcript, subagentRun, activeRunId: initialRunId } = await loadHarnessTarget(ctx, mode, target)); }
  catch (err) { unbindWinEvents(); if (disposed) return; ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); await ctx?.switchView?.(mode === 'project' ? 'dag' : 'launchpad'); return; }
  if (disposed) { unbindWinEvents(); return; }
  const isReadOnly = Boolean(mode === 'project' && node?.data?.readOnly);

  let curProvider = (mode === 'project' ? node.data?.provider : conv.provider) || ctx?.state?.activeProvider || 'gemini';
  let curModelId = (mode === 'project' ? node.data?.modelId : conv.modelId) || ctx?.state?.activeModelId || 'gemini-2.5-pro';
  let curApiKeyId = mode === 'project' ? (node.data?.activeApiKeyId ?? ctx?.state?.activeApiKeyId ?? null) : (conv?.activeApiKeyId ?? ctx?.state?.activeApiKeyId ?? null);
  let curOrchestrate = Boolean(!subagentRun && (mode === 'project' ? node.data?.orchestrateEnabled : conv?.orchestrateEnabled));
  const chatOrch = mode === 'project' ? node?.data?.orchestrationOverride : conv?.orchestrationOverride;
  if (ctx?.state) ctx.state.orchestration = { ...(ctx.state.settings?.orchestration || {}), ...(chatOrch || {}) };
  const effectiveModel = () => (subagentRun ? { provider: curProvider, modelId: curModelId, isOrchestrator: false } : resolveEffectiveHarnessModel({ ctx, mode, node, conv, baseProvider: curProvider, baseModelId: curModelId, orchestrateEnabled: curOrchestrate }));
  const syncHeaderModel = () => { const eff = effectiveModel(); header?.syncModel?.(eff.provider, eff.modelId, eff.isOrchestrator); };
  const txTotals = sumTx(transcript);
  let curCost = mode === 'project' ? Math.max(Number(node.data?.costUsd || 0), txTotals.cost) : Number(conv.totalCostUsd ?? txTotals.cost);
  let curTokens = mode === 'project' ? Math.max(Number(node.data?.tokens || 0), txTotals.tokens) : Number(conv.totalTokens ?? txTotals.tokens);
  let [curInTok, curOutTok, curInCost, curOutCost, curCachedRead, curCachedWrite] = [txTotals.inTok, txTotals.outTok, txTotals.inCost, txTotals.outCost, txTotals.cachedRead, txTotals.cachedWrite];
  const statsExtra = () => ({ inputTokens: curInTok, outputTokens: curOutTok, inputCostUsd: curInCost, outputCostUsd: curOutCost, cachedReadTokens: curCachedRead, cachedWriteTokens: curCachedWrite });

  const shell = mk('section', 'harness-shell'), main = mk('div', 'harness-main'), trailEl = mk('div', 'harness-trail');
  let drawer = null, browserPane = null, lastActualPromptTokens = 0;

  lastActualPromptTokens = extractLastPromptTokensFromTx(transcript);

  const estimateSystemToolTokens = () => {
    const baseTok = mode === 'project' ? 5_500 : 2_000;
    const rulesChars = (ctx?.state?.customizations?.rules || []).reduce((sum, r) => (
      r?.enabled !== false ? sum + Math.min(800, String(r.content || r.preview || '').length) : sum
    ), 0);
    const mcpCount = (ctx?.state?.mcpServers || []).filter((m) => m?.enabled !== false).length;
    return baseTok + Math.ceil(Math.min(12_000, rulesChars) / 3.6) + mcpCount * 450;
  };

  const syncComposerContext = () => {
    const eff = effectiveModel();
    const modelList = ctx?.state?.availableModels || ctx?.state?.discoveredModels || ctx?.state?.models || [];
    const disc = modelList.find((m) => m.provider === eff.provider && m.modelId === eff.modelId)
      || modelList.find((m) => m.modelId === eff.modelId);
    const contextWindow = Number(disc?.contextWindow) > 0 ? Number(disc.contextWindow) : inferFallbackContextWindow(eff.modelId);
    const list = Array.isArray(transcript) ? transcript : [];
    let startIdx = 0;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i]?.role === 'system' && String(list[i]?.content || '').includes('<compacted_history>')) {
        startIdx = i;
        break;
      }
    }
    const historyChars = list.slice(startIdx).reduce((sum, t) => {
      if (t?.status === 'FAILED') return sum;
      if (t?.role === 'user' || t?.role === 'assistant' || (t?.role === 'system' && String(t?.content || '').includes('<compacted_history>'))) {
        return sum + String(t?.content || '').length;
      }
      return sum;
    }, 0);
    composer?.syncContextStats?.({
      provider: eff.provider,
      modelId: eff.modelId,
      contextWindow,
      maxOutputTokens: ctx?.state?.settings?.maxOutputTokens,
      contextWindowCapMode: ctx?.state?.settings?.contextWindowCapMode || 'auto',
      contextWindowCapTokens: ctx?.state?.settings?.contextWindowCapTokens ?? 200_000,
      modelContextCaps: ctx?.state?.settings?.modelContextCaps || {},
      autoCompactTriggerPct: ctx?.state?.settings?.autoCompactTriggerPct ?? 78,
      systemToolTokens: estimateSystemToolTokens(),
      actualPromptTokens: lastActualPromptTokens,
      historyChars,
      pricingCliffTokens: inferPricingCliffTokens(eff.modelId),
    });
  };
  const reloadTx = async (exactTotals = false) => {
    const res = mode === 'project' ? await ctx.invokeIpc('orchestrator:getNodeTranscript', { nodeId: target.nodeId }) : await ctx.invokeIpc('quickChat:getTranscript', { conversationId: conv.id });
    if (disposed) return;
    transcript = hydrateTranscriptFolders(res?.transcript);
    lastActualPromptTokens = extractLastPromptTokensFromTx(transcript);
    drawer?.seedConversationFiles?.(transcript);
    const live = trail.renderTranscript(transcript, res?.activeRunId); if (res?.activeRunId && live) attachLiveStream(res.activeRunId, live);
    void taskBar?.refresh?.();
    const t = sumTx(transcript); curCost = exactTotals ? t.cost : Math.max(curCost, t.cost); curTokens = exactTotals ? t.tokens : Math.max(curTokens, t.tokens);
    [curInTok, curOutTok, curInCost, curOutCost, curCachedRead, curCachedWrite] = exactTotals ? [t.inTok, t.outTok, t.inCost, t.outCost, t.cachedRead, t.cachedWrite] : [Math.max(curInTok, t.inTok), Math.max(curOutTok, t.outTok), Math.max(curInCost, t.inCost), Math.max(curOutCost, t.outCost), Math.max(curCachedRead, t.cachedRead), Math.max(curCachedWrite, t.cachedWrite)];
    header.syncStats(curCost, curTokens, statsExtra());
    syncComposerContext();
  };

  const handleRevertTurn = async (entry) => {
    if (!entry?.id) return;
    if (activeRunId) stopStream();
    try {
      const req = mode === 'project' ? { mode: 'project', nodeId: node.id, targetTurnId: entry.id } : { mode: 'quick_chat', conversationId: conv.id, targetTurnId: entry.id };
      const res = await ctx.invokeIpc('orchestrator:revertTurn', req);
      if (disposed) return;
      await reloadTx(true); composer?.setDraft?.(mapFolderAttachments(res.draft, true));
      ctx?.showToast?.(`Reverted ${res.revertedTurnCount} turn(s), restored ${res.restoredFiles.length} file(s)`);
    } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
  };
  const subAct = (ch, subagentId, msg) => void ctx.invokeIpc(ch, { subagentId }).then((r) => { const patch = ch === 'subagent:cancel' ? { status: 'ABORTED', message: 'Cancelled by user' } : { reverted: true }; trail?.syncSubAgentStatus?.(subagentId, patch); drawer?.recordSubAgentEvent?.({ subagentId, ...patch }); ctx?.showToast?.(typeof msg === 'function' ? msg(r) : msg); drawer?.refresh?.(); }).catch((e) => ctx?.showToast?.(e.message || String(e), 'error'));
  const trail = createHarnessTrailController(trailEl, {
    workspaceId: ctx?.state?.workspaceId,
    onRevertTurn: isReadOnly ? null : (entry) => void handleRevertTurn(entry),
    onContinue: isReadOnly ? null : () => void handleSubmit({ prompt: 'Continue from where you left off and complete the remaining steps.' }),
    onRollbackCheckpoint: isReadOnly || mode !== 'project' ? null : async () => { try { const r = await ctx.invokeIpc('sandbox:rollbackCheckpoint', { nodeId: node.id }); ctx?.showToast?.(`Rolled back ${r.checkpointId}; reverted ${r.revertedSpans} span(s)`); await reloadTx(true); } catch (e) { ctx?.showToast?.(e instanceof Error ? e.message : String(e), 'error'); } },
    onResolveApproval: (decision) => ctx.invokeIpc('orchestrator:resolveToolApproval', decision),
    onPickFolder: (defaultPath) => pickFolderWithFallback(ctx, { title: 'Select Target Folder for Quick Chat', defaultPath: defaultPath || undefined }),
    onQuickChatDirChanged: (dir) => { if (conv && dir) { conv.workingDir = dir; header.syncWorkingDir?.(dir); } },
    shouldAutoScroll: () => trailNav?.isNearBottom?.() ?? true, onTrailChange: () => trailNav?.sync?.(),
    getThinkingVerbosity: () => ctx?.state?.settings?.thinkingVerbosity || 'concise',
    onOpenFile: (filePath, diffText, range) => openFileViewerModal(ctx, { filePath, diffText, startLine: range?.startLine, endLine: range?.endLine, ranges: range?.ranges, conversationId: mode === 'quick_chat' ? conv?.id : undefined }), onOpenUrl: (url, anchorEl, ev) => { const openExt = (u) => { if (window.matrixDesktop?.openExternalUrl) void window.matrixDesktop.openExternalUrl(u).catch(() => {}); else void ctx.invokeIpc('browser:popOut', { url: u }); }; if (ev?.shiftKey) { openExt(url); return; } openUrlActionPopover({ url, anchorEl, onOpenInBuilt: (u) => browserPane?.openUrl?.(u), onOpenExternal: openExt, onCopy: (u) => void navigator.clipboard?.writeText(u).then(() => ctx?.showToast?.('Copied URL')) }); }, onOpenTerminal: (inlineShell, inlineArgs) => openTerminalPopupModal(ctx, { inlineShell, inlineArgs }), onOpenSubAgent: (subagentId) => void ctx?.openNodeHarness?.(subagentId),
    onCancelSubAgent: (subagentId) => subAct('subagent:cancel', subagentId, 'Sub-agent cancelled'), onRevertSubAgent: (subagentId) => subAct('subagent:revert', subagentId, (r) => `Reverted ${r?.restoredFiles?.length ?? 0} file(s)`),
    onStepEvent: (ev) => {
      if (ev?.kind === 'file' && ev.filePath) drawer?.recordModifiedFile?.(ev.filePath, ev.diffText, ev.toolName, ev.action);
      else if (ev?.kind === 'subagent') drawer?.recordSubAgentEvent?.(ev.payload);
      else if (ev?.kind === 'browser') { browserPane?.update?.(ev.payload); if (ev.payload?.status === 'running' && !browserPane?.isOpen?.()) browserPane?.setOpen?.(true); }
      else if (ev?.kind === 'browser_idle') browserPane?.markIdle?.();
      else if (ev?.kind === 'task_list') { taskBar?.setTasks?.(ev.tasks); void drawer?.refreshTasks?.(); }
      else if (ev?.kind === 'context_usage' && Number(ev.promptTokens) > 0) { lastActualPromptTokens = Number(ev.promptTokens); syncComposerContext(); }
    },
  });
  trailNav = createHarnessTrailNav(trailEl);

  const handleArchive = async () => {
    if (mode !== 'quick_chat') { promptArchiveNode(ctx, node, () => ctx?.switchView?.('dag')); return; }
    const res = await ctx.invokeIpc('quickChat:setArchived', { conversationId: conv.id, archived: !conv.archivedAt });
    conv.archivedAt = res?.archivedAt ?? null; header.syncArchived(conv.archivedAt);
    await ctx?.refreshQuickChats?.(); ctx?.showToast?.(conv.archivedAt ? `Archived "${conv.title}"` : `Restored "${conv.title}"`);
  };
  const handleDelete = () => (mode === 'quick_chat' ? promptDeleteQuickChat(ctx, conv, () => ctx?.switchView?.('launchpad')) : promptDeleteNode(ctx, node, () => ctx?.switchView?.('dag')));
  const handleSlashCommand = ({ command, args }) => handleHarnessSlashCommand({ command, args, mode, node, curProvider, curModelId, ctx, handleArchive, reloadTx });

  const initEff = effectiveModel();
  const header = buildHarnessHeader({
    mode, title: mode === 'project' ? (node.data?.label || node.id) : conv.title, subagentRun,
    provider: initEff.provider, modelId: initEff.modelId, isOrchestrator: initEff.isOrchestrator, costUsd: curCost, totalTokens: curTokens, ...statsExtra(), node, groups, conv, ctx,
    onBack: () => (subagentRun ? (subagentRun.parentNodeId ? ctx?.openNodeHarness?.(subagentRun.parentNodeId) : ctx?.switchView?.('dag')) : mode === 'project' && ctx?.jumpToDagNode ? ctx.jumpToDagNode(node.id) : ctx?.switchView?.(mode === 'project' ? 'dag' : 'launchpad')),
    onRename: async (nextTitle) => { if (mode === 'project') { node.data = { ...(node.data || {}), label: nextTitle }; ctx?.setSelectedNodeInfo?.({ id: node.id, label: nextTitle, phase: node.data?.phase, provider: curProvider, modelId: curModelId }); } else { conv.title = nextTitle; await ctx?.refreshQuickChats?.(); } },
    onNodePatch: (patch) => { node.data = { ...(node.data || {}), ...patch }; ctx?.setSelectedNodeInfo?.({ id: node.id, label: node.data?.label || node.id, phase: node.data?.phase, provider: curProvider, modelId: curModelId }); },
    onToggleDrawer: () => { if (drawer) header.setDrawerOpen(drawer.toggle()); },
    onToggleBrowser: () => { if (browserPane) header.setBrowserOpen(browserPane.toggle()); },
    onPromote: () => openPromoteProjectModal(ctx, conv, () => ctx?.switchView?.('dag')),
    onToggleArchive: handleArchive, onDelete: handleDelete, onCancelSubAgent: (rev) => void subBridge?.cancel(rev), onRevertSubAgent: () => void subBridge?.revert(),
  });

  browserPane = buildHarnessBrowserPane({ ctx, onVisibilityChange: (open) => header.setBrowserOpen(open) });
  drawer = buildHarnessSideDrawer({ mode, node, conv, handoffMd, ctx, deferInitialRefresh: true, onReload: reloadTx, onMentionPath: (p, isDir) => composer?.insertMention?.(p, isDir), onVisibilityChange: (open) => header.setDrawerOpen(open), onTaskMutated: () => { void taskBar?.refresh?.(); }, onSubAgentMutated: (id, patch) => trail?.syncSubAgentStatus?.(id, patch), onSyncSubAgents: (items) => { for (const it of items) if (it.subagentId) trail?.syncSubAgentStatus?.(it.subagentId, it); } });
  drawer.seedConversationFiles(hydrateTranscriptFolders(transcript));
  header.setDrawerOpen(drawer.isOpen());

  const attachLiveStream = (runId, liveTurn) => {
    activeRunId = runId; isStreamingRef.current = true; composer?.syncStreaming?.();
    activeEs = openTurnSseStream({
      runId, liveTurn, isActive: (es) => !disposed && activeEs === es,
      onTerminal: (evtName, parsed) => {
        stopStream(); const p = parsed?.payload || {};
        curCost += Number(p.costUsd || 0); curTokens += Number(p.totalTokens || 0); curInTok += Number(p.inputTokens || 0); curOutTok += Number(p.outputTokens || 0); curInCost += Number(p.inputCostUsd || 0); curOutCost += Number(p.outputCostUsd || 0); curCachedRead += Number(p.cachedReadTokens || 0); curCachedWrite += Number(p.cachedWriteTokens || 0);
        if (Number(p.lastStepPromptTokens) > 0) lastActualPromptTokens = Number(p.lastStepPromptTokens);
        if (evtName === 'turn_completed' && p.content && Array.isArray(transcript)) {
          transcript.push({ id: p.turnId || `a-${Date.now()}`, role: 'assistant', status: p.status || 'COMPLETED', content: String(p.content) });
        }
        header.syncStats(curCost, curTokens, statsExtra()); ctx?.refreshTopTelemetry?.(); syncComposerContext();
        if (evtName === 'turn_completed') {
          if (p.warning === 'NO_VAULT_KEY') ctx?.showToast?.(`No API keys added to Vault for ${curProvider}. Open Vault & MCP (Ctrl+4).`, 'error');
          else if (p.warning === 'LOCAL_RUNTIME_OFFLINE') ctx?.showToast?.(`Local runtime ${curProvider} is offline.`, 'error');
          if (mode === 'project') drawer?.refresh?.(); else { void drawer?.refresh?.(); void ctx?.refreshQuickChats?.(); }
          if (queuedPending) { queuedPending = false; setTimeout(() => { if (!disposed && !activeRunId) void reloadTx(); }, 120); }
        } else if (evtName === 'turn_error') {
          ctx?.showToast?.(formatApiError(p.error || 'Turn failed', { provider: curProvider, modelId: curModelId }).summary, 'error');
          if (queuedPending) { queuedPending = false; setTimeout(() => { if (!disposed && !activeRunId) void reloadTx(); }, 120); }
        } else {
          ctx?.showToast?.('Turn aborted');
          if (queuedPending) { queuedPending = false; setTimeout(() => { if (!disposed && !activeRunId) void reloadTx(); }, 120); }
        }
      },
      onDisconnect: () => { stopStream(); liveTurn.finalize({ status: 'FAILED', error: 'Turn stream disconnected.' }); ctx?.showToast?.('Turn stream disconnected', 'error'); },
    });
  };

  const handleSubmit = async (input) => {
    if (subBridge) { await subBridge.submitMessage(input.prompt); return; }
    if (await tryInvokeAutomationSlash({ ctx, mode, node, prompt: input.prompt, composer, reloadTx })) return;

    const payload = { mode, ...(mode === 'project' ? { nodeId: node.id } : { conversationId: conv.id }), ...(input.concurrencyMode ? { concurrencyMode: input.concurrencyMode } : {}), ...(input.orchestrate ? { orchestrate: true } : {}), prompt: input.prompt, provider: curProvider, modelId: curModelId, ...(curApiKeyId ? { apiKeyId: curApiKeyId } : {}), thinkingLevel: input.thinkingLevel, confidencePct: input.confidencePct, skillNames: input.skillNames, filePaths: input.filePaths, folderPaths: input.folderPaths, mcpServerIds: input.mcpServerIds, attachments: input.attachments };
    try {
      const res = await ctx.invokeIpc('orchestrator:startTurn', payload);
      if (disposed) return;
      if (res?.status === 'QUEUED' || res?.status === 'STEERED') {
        queuedPending = true;
        composer.resetInputs();
        renderPendingTurnCard({ ctx, trail, mode, node, conv, res, prompt: input.prompt });
        return;
      }
      if (res?.status === 'CLARIFICATION_REQUIRED') {
        trail.appendUserTurn(userEntry(input, curProvider, curModelId, res.userTurnId, res.userTurnIndex)); trail.appendSystemCard(res.clarificationPrompt || 'Clarification required by Step 0 Confidence Gate.', 'PAUSED_GATE'); composer.resetInputs(); ctx?.showToast?.('Step 0 Confidence Gate paused turn', 'error'); return;
      }
      if (res?.status !== 'STARTED' || !res.runId) return;
      const uEntry = userEntry(input, curProvider, curModelId, res.userTurnId, res.userTurnIndex);
      if (Array.isArray(transcript)) transcript.push(uEntry);
      composer.resetInputs(); trail.appendUserTurn(uEntry); syncComposerContext(); for (const fp of input.filePaths || []) drawer?.recordModifiedFile?.(fp, '', '', 'ATTACHED');
      const eff = effectiveModel();
      attachLiveStream(res.runId, trail.beginStreamingTurn(res.turnId, eff.provider, eff.modelId));
    } catch (err) { stopStream(); ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
  };
  const handleAbort = async () => { if (!activeRunId) return; try { const r = await (await (ctx.authedFetch || fetch)('/api/turns/' + encodeURIComponent(activeRunId) + '/abort', { method: 'POST' })).json().catch(() => null); if (!r?.aborted) stopStream(); } catch (err) { stopStream(); ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); } };
  let footerEl;
  if (isReadOnly) {
    footerEl = buildReadOnlyBanner({ node, ctx }).el;
  } else {
    composer = buildHarnessComposer({ mode, draftKey: mode === 'project' ? `project:${node.id}` : `quick_chat:${conv.id}`, ctx, isStreamingRef, onSubmit: handleSubmit, onAbort: handleAbort, onSlashCommand: handleSlashCommand, onPersistPrefs: (patch) => persistThreadPrefs(ctx, mode, node, conv, patch) });
    const thBase = resolveModelThinking(ctx, curProvider, curModelId), initThink = resolveInitialThreadThinking(ctx, mode, node, conv, curProvider, curModelId, resolveModelThinking);
    composer.syncThinking(thBase.supportsThinking, initThink, curProvider, curModelId); composer.setOrchestrate?.(Boolean(mode === 'project' ? node.data?.orchestrateEnabled : conv.orchestrateEnabled)); syncComposerContext();
    if (subagentRun) { subBridge = createSubAgentHarnessBridge({ ctx, initialRun: subagentRun, trail, header, drawer, composer, isDisposed: () => disposed }); for (const fp of subagentRun.editedFiles || []) drawer?.recordModifiedFile?.(fp, '', 'edit_file'); subBridge.startPolling(); }
    else if (mode === 'project' && node?.id) { nodeEventsEs = attachNodeContinuationStream({ nodeId: node.id, isDisposed: () => disposed, getActiveRunId: (k) => (k === 'es' ? activeEs : activeRunId), setActiveRun: (r, es) => { activeRunId = r; activeEs = es; isStreamingRef.current = true; }, trail, composer, curProvider, curModelId, ctx, drawer, onStop: stopStream }); }
    footerEl = composer.el;
  }
  let savedScroll = null, wasNearBottom = true;
  const snapBottom = () => { trailNav.scrollToBottom(false); trailNav.sync(); if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => { if (!disposed) { trailNav.scrollToBottom(false); trailNav.sync(); } }); };
  const restoreScroll = () => { if (wasNearBottom || savedScroll === null) { snapBottom(); return; } trailEl.scrollTop = savedScroll; trailNav.sync(); if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => { if (!disposed && savedScroll !== null) { trailEl.scrollTop = savedScroll; trailNav.sync(); } }); };
  if (ctx?.state) {
    ctx.state.onPaneDetach = () => { wasNearBottom = trailNav.isNearBottom(); savedScroll = trailEl.scrollTop; };
    ctx.state.onPaneAttach = restoreScroll;
    const initThink = resolveInitialThreadThinking(ctx, mode, node, conv, curProvider, curModelId, resolveModelThinking);
    ctx.state.persistChatOrchestration = (roleTarget, nextCfg) => {
      const cur = (mode === 'project' ? node?.data?.orchestrationOverride : conv?.orchestrationOverride) || {};
      const merged = { ...cur, [roleTarget]: nextCfg };
      persistThreadPrefs(ctx, mode, node, conv, { orchestrationOverride: merged });
      if (ctx?.state) ctx.state.orchestration = { ...(ctx.state.settings?.orchestration || {}), ...merged };
      syncHeaderModel(); syncComposerContext();
    };
    ctx.state.syncHarnessContext = syncComposerContext;
    ctx.state.syncHarnessModel = (provider, modelId, _displayName, apiKeyId) => { curProvider = provider || curProvider; curModelId = modelId || curModelId; if (apiKeyId !== undefined) curApiKeyId = apiKeyId; syncHeaderModel(); const th = resolveModelThinking(ctx, curProvider, curModelId); composer?.syncThinking?.(th.supportsThinking, ctx.state.thinkingLevel || th.thinkingLevel, curProvider, curModelId); syncComposerContext(); };
    ctx.state.onPaneActivate = () => { const th = resolveInitialThreadThinking(ctx, mode, node, conv, curProvider, curModelId, resolveModelThinking); ctx.state.syncLlmSwitcher?.(curProvider, curModelId, undefined, th, curApiKeyId); syncComposerContext(); trailNav?.sync?.(); };
    ctx.state.syncLlmSwitcher?.(curProvider, curModelId, undefined, initThink, curApiKeyId);
  }
  const liveInit = trail.renderTranscript(hydrateTranscriptFolders(transcript), initialRunId, {
    isExternalActive: subagentRun?.status === 'RUNNING' || subagentRun?.status === 'QUEUED',
  }); if (initialRunId && liveInit) attachLiveStream(initialRunId, liveInit);
  taskBar = createHarnessTaskBar({ mode, nodeId: mode === 'project' ? node.id : undefined, conversationId: mode === 'quick_chat' ? conv.id : undefined, ctx, readOnly: isReadOnly, onTasksChanged: (next) => { void drawer?.refreshTasks?.(next); } }); void taskBar.refresh();
  unsubTasks = subscribeHarnessTaskUpdates({ mode, workspaceId: ctx?.state?.workspaceId, nodeId: node?.id, conversationId: conv?.id, hasSharedStream: Boolean(ctx?.state?.daemonSseActive), isDisposed: () => disposed, onTaskUpdated: ({ sameNode, event }) => { const live = Array.isArray(event?.payload?.tasks) ? event.payload.tasks : null; if (sameNode) { if (live) taskBar?.setTasks?.(live); else void taskBar?.refresh?.(); } void drawer?.refreshTasks?.(sameNode ? live : null); } });
  main.append(trailNav.el, browserPane.el); if (drawer) main.append(drawer.el);
  shell.append(header.el, taskBar.el, main, footerEl); container.replaceChildren(shell);
  snapBottom(); composer?.focus?.();
}
