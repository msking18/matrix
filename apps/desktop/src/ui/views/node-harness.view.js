/** @fileoverview Perspective: Full-Viewport Shared Node Harness UI (Project DAG & Impromptu modes, live SSE stream). */
import { buildHarnessHeader } from '../components/harness-header.js';
import { buildHarnessSideDrawer } from '../components/harness-side-drawer.js';
import { buildHarnessBrowserPane } from '../components/harness-browser-pane.js';
import { createHarnessTrailController } from '../components/harness-stream-renderer.js';
import { buildHarnessComposer } from '../components/harness-composer.js';
import { buildReadOnlyBanner } from '../components/harness-readonly-bar.js';
import { hydrateTranscriptFolders, mapFolderAttachments } from '../components/harness-composer-chips.js';
import { attachNodeContinuationStream, loadHarnessTarget, openTurnSseStream, resolveModelThinking } from '../components/harness-composer-helpers.js';
import { createSubAgentHarnessBridge } from '../components/harness-subagent-bridge.js';
import { createHarnessTrailNav } from '../components/harness-trail-nav.js';
import { promptArchiveNode, promptDeleteImpromptu, promptDeleteNode } from '../components/confirm-modal.js';
import { openPromoteProjectModal } from '../components/workspace-modals.js';
import { openFileViewerModal } from '../components/file-viewer-modal.js';
import { formatApiError } from '../components/error-formatter.js';
import { createHarnessTaskBar } from '../components/harness-task-bar.js';
import { handleHarnessSlashCommand, persistThreadPrefs, resolveInitialThreadThinking, subscribeHarnessTaskUpdates, sumTx, userEntry } from './node-harness-helpers.js';

const mk = (tag, cls) => Object.assign(document.createElement(tag), cls ? { className: cls } : {});

function inferFallbackContextWindow(modelId) {
  const id = String(modelId || '');
  if (/^gemini-/i.test(id)) return 1_000_000;
  if (/^gpt-4\.1/i.test(id)) return 1_047_576;
  if (/^gpt-5/i.test(id)) return 400_000;
  if (/^(?:claude-|o[134](?:-|$))/i.test(id)) return 200_000;
  return 128_000;
}

function inferPricingCliffTokens(modelId) {
  const id = String(modelId || '');
  if (/claude-haiku-5-5/i.test(id)) return 100_000;
  if (/gemini-(?:2\.5-pro|3(?:\.1)?-pro|4)|claude-sonnet-4-[56]/i.test(id)) return 200_000;
  return null;
}

/** Mounts the full-viewport Shared Node Harness into `container` for Project or Impromptu mode. */
export async function mountNodeHarnessView(container, ctx) {
  const target = ctx?.state?.harnessTarget;
  const mode = target?.mode === 'project' || target?.mode === 'impromptu' ? target.mode : null;
  if (!mode || (mode === 'project' && !target.nodeId) || (mode === 'impromptu' && !target.conversationId)) { await ctx?.switchView?.(mode === 'project' ? 'dag' : 'launchpad'); return; }

  let disposed = false, activeEs = null, nodeEventsEs = null, unsubTasks = null, activeRunId = null, composer = null, subBridge = null, trailNav = null, taskBar = null, queuedPending = false;
  const isStreamingRef = { current: false };
  const stopStream = () => { if (activeEs) { activeEs.close(); activeEs = null; } activeRunId = null; isStreamingRef.current = false; composer?.syncStreaming?.(); };
  const onModelChanged = (ev) => {
    if (disposed) return;
    const d = ev?.detail || {}, ht = ctx?.state?.harnessTarget;
    const sameTarget = !ht || (ht.mode === mode && (mode === 'project' ? ht.nodeId === node?.id : ht.conversationId === conv?.id));
    if (sameTarget && d.provider && d.modelId) { curProvider = d.provider; curModelId = d.modelId; header?.syncModel?.(curProvider, curModelId); }
    const th = resolveModelThinking(ctx, d.provider || curProvider, d.modelId || curModelId);
    composer?.syncThinking?.(d.supportsThinking ?? th.supportsThinking, d.thinkingLevel ?? th.thinkingLevel, d.provider || curProvider, d.modelId || curModelId);
    ctx?.state?.syncHarnessContext?.();
  };
  window.addEventListener('matrix:model-changed', onModelChanged);
  if (ctx?.state) ctx.state.activeHarnessCleanup = () => {
    disposed = true; stopStream(); nodeEventsEs?.close(); nodeEventsEs = null; unsubTasks?.(); unsubTasks = null;
    trailNav?.dispose?.(); subBridge?.dispose?.(); taskBar?.dispose?.(); composer?.dispose?.(); drawer?.dispose?.(); window.removeEventListener('matrix:model-changed', onModelChanged);
    if (ctx?.state) {
      ctx.state.syncHarnessModel = null;
      ctx.state.syncHarnessContext = null;
      ctx.state.persistChatOrchestration = null;
      ctx.state.orchestration = ctx.state.settings?.orchestration || null;
    }
  };

  let node = null, groups = [], conv = null, handoffMd = '', transcript = [], subagentRun = null, initialRunId;
  try { ({ node, groups, conv, handoffMd, transcript, subagentRun, activeRunId: initialRunId } = await loadHarnessTarget(ctx, mode, target)); }
  catch (err) { if (disposed) return; ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); await ctx?.switchView?.(mode === 'project' ? 'dag' : 'launchpad'); return; }
  if (disposed) return;
  const isReadOnly = Boolean(mode === 'project' && node?.data?.readOnly);

  let curProvider = (mode === 'project' ? node.data?.provider : conv.provider) || ctx?.state?.activeProvider || 'gemini';
  let curModelId = (mode === 'project' ? node.data?.modelId : conv.modelId) || ctx?.state?.activeModelId || 'gemini-2.5-pro';
  let curApiKeyId = mode === 'project' ? (node.data?.activeApiKeyId ?? ctx?.state?.activeApiKeyId ?? null) : (ctx?.state?.activeApiKeyId ?? null);
  const txTotals = sumTx(transcript);
  let curCost = mode === 'project' ? Math.max(Number(node.data?.costUsd || 0), txTotals.cost) : Number(conv.totalCostUsd ?? txTotals.cost);
  let curTokens = mode === 'project' ? Math.max(Number(node.data?.tokens || 0), txTotals.tokens) : Number(conv.totalTokens ?? txTotals.tokens);
  let [curInTok, curOutTok, curInCost, curOutCost] = [txTotals.inTok, txTotals.outTok, txTotals.inCost, txTotals.outCost];
  const statsExtra = () => ({ inputTokens: curInTok, outputTokens: curOutTok, inputCostUsd: curInCost, outputCostUsd: curOutCost });

  const shell = mk('section', 'harness-shell'), main = mk('div', 'harness-main'), trailEl = mk('div', 'harness-trail');
  let drawer = null, browserPane = null, lastActualPromptTokens = 0;

  const extractLastPromptTokensFromTx = (entries) => {
    let found = 0;
    for (const e of entries || []) {
      for (const ev of e?.events || []) {
        if (ev?.eventType === 'status' && ev?.payload?.state === 'CONTEXT_USAGE' && Number(ev.payload.promptTokens) > 0) {
          found = Number(ev.payload.promptTokens);
        } else if (ev?.eventType === 'turn_completed' && Number(ev?.payload?.lastStepPromptTokens) > 0) {
          found = Number(ev.payload.lastStepPromptTokens);
        }
      }
    }
    return found;
  };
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
    const modelList = ctx?.state?.availableModels || ctx?.state?.discoveredModels || ctx?.state?.models || [];
    const disc = modelList.find((m) => m.provider === curProvider && m.modelId === curModelId)
      || modelList.find((m) => m.modelId === curModelId);
    const contextWindow = Number(disc?.contextWindow) > 0 ? Number(disc.contextWindow) : inferFallbackContextWindow(curModelId);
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
      provider: curProvider,
      modelId: curModelId,
      contextWindow,
      maxOutputTokens: ctx?.state?.settings?.maxOutputTokens,
      contextWindowCapMode: ctx?.state?.settings?.contextWindowCapMode || 'auto',
      contextWindowCapTokens: ctx?.state?.settings?.contextWindowCapTokens ?? 200_000,
      autoCompactTriggerPct: ctx?.state?.settings?.autoCompactTriggerPct ?? 78,
      systemToolTokens: estimateSystemToolTokens(),
      actualPromptTokens: lastActualPromptTokens,
      historyChars,
      pricingCliffTokens: inferPricingCliffTokens(curModelId),
    });
  };
  const reloadTx = async (exactTotals = false) => {
    const res = mode === 'project' ? await ctx.invokeIpc('orchestrator:getNodeTranscript', { nodeId: target.nodeId }) : await ctx.invokeIpc('impromptu:getTranscript', { conversationId: conv.id });
    if (disposed) return;
    transcript = hydrateTranscriptFolders(res?.transcript);
    lastActualPromptTokens = extractLastPromptTokensFromTx(transcript);
    drawer?.seedConversationFiles?.(transcript);
    const live = trail.renderTranscript(transcript, res?.activeRunId); if (res?.activeRunId && live) attachLiveStream(res.activeRunId, live);
    void taskBar?.refresh?.();
    const t = sumTx(transcript); curCost = exactTotals ? t.cost : Math.max(curCost, t.cost); curTokens = exactTotals ? t.tokens : Math.max(curTokens, t.tokens);
    [curInTok, curOutTok, curInCost, curOutCost] = exactTotals ? [t.inTok, t.outTok, t.inCost, t.outCost] : [Math.max(curInTok, t.inTok), Math.max(curOutTok, t.outTok), Math.max(curInCost, t.inCost), Math.max(curOutCost, t.outCost)];
    header.syncStats(curCost, curTokens, statsExtra());
    syncComposerContext();
  };

  const handleRevertTurn = async (entry) => {
    if (!entry?.id) return;
    if (activeRunId) stopStream();
    try {
      const req = mode === 'project' ? { mode: 'project', nodeId: node.id, targetTurnId: entry.id } : { mode: 'impromptu', conversationId: conv.id, targetTurnId: entry.id };
      const res = await ctx.invokeIpc('orchestrator:revertTurn', req);
      if (disposed) return;
      await reloadTx(true); composer?.setDraft?.(mapFolderAttachments(res.draft, true));
      ctx?.showToast?.(`Reverted ${res.revertedTurnCount} turn(s), restored ${res.restoredFiles.length} file(s)`);
    } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
  };
  const subAct = (ch, subagentId, msg) => void ctx.invokeIpc(ch, { subagentId }).then((r) => { ctx?.showToast?.(typeof msg === 'function' ? msg(r) : msg); drawer?.refresh?.(); }).catch((e) => ctx?.showToast?.(e.message || String(e), 'error'));
  const trail = createHarnessTrailController(trailEl, {
    workspaceId: ctx?.state?.workspaceId,
    onRevertTurn: isReadOnly ? null : (entry) => void handleRevertTurn(entry),
    onContinue: isReadOnly ? null : () => void handleSubmit({ prompt: 'Continue from where you left off and complete the remaining steps.' }),
    onRollbackCheckpoint: isReadOnly || mode !== 'project' ? null : async () => { try { const r = await ctx.invokeIpc('sandbox:rollbackCheckpoint', { nodeId: node.id }); ctx?.showToast?.(`Rolled back ${r.checkpointId}; reverted ${r.revertedSpans} span(s)`); await reloadTx(true); } catch (e) { ctx?.showToast?.(e instanceof Error ? e.message : String(e), 'error'); } },
    onResolveApproval: (decision) => ctx.invokeIpc('orchestrator:resolveToolApproval', decision),
    onPickFolder: async (defaultPath) => { const r = await ctx.invokeIpc('dialog:pickFolder', { title: 'Select Target Folder for Quick Chat', defaultPath: defaultPath || undefined }); return r?.cancelled ? null : (r?.path || null); },
    onImpromptuDirChanged: (dir) => { if (conv && dir) { conv.workingDir = dir; header.syncWorkingDir?.(dir); } },
    shouldAutoScroll: () => trailNav?.isNearBottom?.() ?? true, onTrailChange: () => trailNav?.sync?.(),
    onOpenFile: (filePath, diffText) => openFileViewerModal(ctx, { filePath, diffText, conversationId: mode === 'impromptu' ? conv?.id : undefined }), onOpenSubAgent: (subagentId) => void ctx?.openNodeHarness?.(subagentId),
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
    if (mode !== 'impromptu') { promptArchiveNode(ctx, node, () => ctx?.switchView?.('dag')); return; }
    const res = await ctx.invokeIpc('impromptu:setArchived', { conversationId: conv.id, archived: !conv.archivedAt });
    conv.archivedAt = res?.archivedAt ?? null; header.syncArchived(conv.archivedAt);
    await ctx?.refreshQuickChats?.(); ctx?.showToast?.(conv.archivedAt ? `Archived "${conv.title}"` : `Restored "${conv.title}"`);
  };
  const handleDelete = () => (mode === 'impromptu' ? promptDeleteImpromptu(ctx, conv, () => ctx?.switchView?.('launchpad')) : promptDeleteNode(ctx, node, () => ctx?.switchView?.('dag')));
  const handleSlashCommand = ({ command, args }) => handleHarnessSlashCommand({ command, args, mode, node, curProvider, curModelId, ctx, handleArchive, reloadTx });

  const header = buildHarnessHeader({
    mode, title: mode === 'project' ? (node.data?.label || node.id) : conv.title, subagentRun,
    provider: curProvider, modelId: curModelId, costUsd: curCost, totalTokens: curTokens, ...statsExtra(), node, groups, conv, ctx,
    onBack: () => (subagentRun ? (subagentRun.parentNodeId ? ctx?.openNodeHarness?.(subagentRun.parentNodeId) : ctx?.switchView?.('dag')) : mode === 'project' && ctx?.jumpToDagNode ? ctx.jumpToDagNode(node.id) : ctx?.switchView?.(mode === 'project' ? 'dag' : 'launchpad')),
    onRename: async (nextTitle) => { if (mode === 'project') { node.data = { ...(node.data || {}), label: nextTitle }; ctx?.setSelectedNodeInfo?.({ id: node.id, label: nextTitle, phase: node.data?.phase, provider: curProvider, modelId: curModelId }); } else { conv.title = nextTitle; await ctx?.refreshQuickChats?.(); } },
    onNodePatch: (patch) => { node.data = { ...(node.data || {}), ...patch }; ctx?.setSelectedNodeInfo?.({ id: node.id, label: node.data?.label || node.id, phase: node.data?.phase, provider: curProvider, modelId: curModelId }); },
    onToggleDrawer: () => { if (drawer) header.setDrawerOpen(drawer.toggle()); },
    onToggleBrowser: () => { if (browserPane) header.setBrowserOpen(browserPane.toggle()); },
    onPromote: () => openPromoteProjectModal(ctx, conv, () => ctx?.switchView?.('dag')),
    onToggleArchive: handleArchive, onDelete: handleDelete, onCancelSubAgent: (rev) => void subBridge?.cancel(rev), onRevertSubAgent: () => void subBridge?.revert(),
  });

  browserPane = buildHarnessBrowserPane({ ctx, onVisibilityChange: (open) => header.setBrowserOpen(open) });
  drawer = buildHarnessSideDrawer({ mode, node, conv, handoffMd, ctx, onReload: reloadTx, onVisibilityChange: (open) => header.setDrawerOpen(open), onTaskMutated: () => { void taskBar?.refresh?.(); } });
  drawer.seedConversationFiles(hydrateTranscriptFolders(transcript));
  header.setDrawerOpen(drawer.isOpen());

  const attachLiveStream = (runId, liveTurn) => {
    activeRunId = runId; isStreamingRef.current = true; composer?.syncStreaming?.();
    activeEs = openTurnSseStream({
      runId, liveTurn, isActive: (es) => !disposed && activeEs === es,
      onTerminal: (evtName, parsed) => {
        stopStream(); const p = parsed?.payload || {};
        curCost += Number(p.costUsd || 0); curTokens += Number(p.totalTokens || 0); curInTok += Number(p.inputTokens || 0); curOutTok += Number(p.outputTokens || 0); curInCost += Number(p.inputCostUsd || 0); curOutCost += Number(p.outputCostUsd || 0);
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
    if (mode === 'project' && /^\/auto:([^\s]+)/i.test(input.prompt)) {
      const autoId = input.prompt.match(/^\/auto:([^\s]+)/i)[1];
      try {
        const res = await ctx.invokeIpc('automation:invoke', { automationId: autoId, parentNodeId: node.id });
        composer.resetInputs();
        ctx?.showToast?.(`Automation "${res?.automation?.title || autoId}" ${res?.status === 'BLOCKED' ? 'blocked' : 'completed'}`, res?.status === 'BLOCKED' ? 'error' : 'info');
        await reloadTx(); ctx?.refreshTopTelemetry?.();
      } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
      return;
    }

    const payload = { mode, ...(mode === 'project' ? { nodeId: node.id } : { conversationId: conv.id }), ...(input.concurrencyMode ? { concurrencyMode: input.concurrencyMode } : {}), ...(input.orchestrate ? { orchestrate: true } : {}), prompt: input.prompt, provider: curProvider, modelId: curModelId, ...(curApiKeyId ? { apiKeyId: curApiKeyId } : {}), thinkingLevel: input.thinkingLevel, confidencePct: input.confidencePct, skillNames: input.skillNames, filePaths: input.filePaths, folderPaths: input.folderPaths, mcpServerIds: input.mcpServerIds, attachments: input.attachments };
    try {
      const res = await ctx.invokeIpc('orchestrator:startTurn', payload);
      if (disposed) return;
      if (res?.status === 'QUEUED' || res?.status === 'STEERED') {
        const isSteer = res.status === 'STEERED';
        queuedPending = true;
        composer.resetInputs();
        const scopeBase = { mode, ...(mode === 'project' ? { nodeId: node.id, workspaceId: ctx?.state?.workspaceId } : { conversationId: conv.id }), kind: isSteer ? 'steered' : 'queued', itemId: res.queueItemId, ...(res.runId ? { runId: res.runId } : {}) };
        trail.appendPendingMessageCard({
          kind: isSteer ? 'steered' : 'queued',
          itemId: res.queueItemId,
          prompt: input.prompt,
          queuePosition: res.queuePosition || 1,
          onEdit: async (nextPrompt) => {
            if (!res.queueItemId) return false;
            try {
              const r = await ctx.invokeIpc('orchestrator:updatePendingMessage', { ...scopeBase, prompt: nextPrompt });
              if (r?.updated) { ctx?.showToast?.('Pending message updated'); return true; }
              ctx?.showToast?.('Message was already read by the agent', 'error');
              return false;
            } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); return false; }
          },
          onDelete: async () => {
            if (!res.queueItemId) return false;
            try {
              const r = await ctx.invokeIpc('orchestrator:deletePendingMessage', scopeBase);
              if (r?.deleted) { ctx?.showToast?.('Pending message removed'); return true; }
              ctx?.showToast?.('Message was already read by the agent', 'error');
              return false;
            } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); return false; }
          },
        });
        ctx?.showToast?.(isSteer ? 'Steer queued for active run' : `Turn queued (#${res.queuePosition || 1})`);
        return;
      }
      if (res?.status === 'CLARIFICATION_REQUIRED') {
        trail.appendUserTurn(userEntry(input, curProvider, curModelId, res.userTurnId, res.userTurnIndex)); trail.appendSystemCard(res.clarificationPrompt || 'Clarification required by Step 0 Confidence Gate.', 'PAUSED_GATE'); composer.resetInputs(); ctx?.showToast?.('Step 0 Confidence Gate paused turn', 'error'); return;
      }
      if (res?.status !== 'STARTED' || !res.runId) return;
      const uEntry = userEntry(input, curProvider, curModelId, res.userTurnId, res.userTurnIndex);
      if (Array.isArray(transcript)) transcript.push(uEntry);
      composer.resetInputs(); trail.appendUserTurn(uEntry); syncComposerContext(); for (const fp of input.filePaths || []) drawer?.recordModifiedFile?.(fp, '', '', 'ATTACHED');
      attachLiveStream(res.runId, trail.beginStreamingTurn(res.turnId, curProvider, curModelId));
    } catch (err) { stopStream(); ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
  };
  const handleAbort = async () => { if (!activeRunId) return; try { const r = await (await (ctx.authedFetch || fetch)('/api/turns/' + encodeURIComponent(activeRunId) + '/abort', { method: 'POST' })).json().catch(() => null); if (!r?.aborted) stopStream(); } catch (err) { stopStream(); ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); } };
  let footerEl;
  if (isReadOnly) {
    footerEl = buildReadOnlyBanner({ node, ctx }).el;
  } else {
    composer = buildHarnessComposer({ mode, draftKey: mode === 'project' ? `project:${node.id}` : `impromptu:${conv.id}`, ctx, isStreamingRef, onSubmit: handleSubmit, onAbort: handleAbort, onSlashCommand: handleSlashCommand, onPersistPrefs: (patch) => persistThreadPrefs(ctx, mode, node, conv, patch) });
    const thBase = resolveModelThinking(ctx, curProvider, curModelId), initThink = resolveInitialThreadThinking(ctx, mode, node, conv, curProvider, curModelId, resolveModelThinking);
    composer.syncThinking(thBase.supportsThinking, initThink, curProvider, curModelId); composer.setOrchestrate?.(Boolean(mode === 'project' ? node.data?.orchestrateEnabled : conv.orchestrateEnabled)); syncComposerContext();
    if (subagentRun) { subBridge = createSubAgentHarnessBridge({ ctx, initialRun: subagentRun, trail, header, drawer, composer, isDisposed: () => disposed }); for (const fp of subagentRun.editedFiles || []) drawer?.recordModifiedFile?.(fp, '', 'edit_file'); subBridge.startPolling(); }
    else if (mode === 'project' && node?.id) { nodeEventsEs = attachNodeContinuationStream({ nodeId: node.id, isDisposed: () => disposed, getActiveRunId: (k) => (k === 'es' ? activeEs : activeRunId), setActiveRun: (r, es) => { activeRunId = r; activeEs = es; isStreamingRef.current = true; }, trail, composer, curProvider, curModelId, ctx, drawer, onStop: stopStream }); }
    footerEl = composer.el;
  }
  if (ctx?.state) {
    const initThink = resolveInitialThreadThinking(ctx, mode, node, conv, curProvider, curModelId, resolveModelThinking);
    const chatOrch = mode === 'project' ? node?.data?.orchestrationOverride : conv?.orchestrationOverride;
    ctx.state.orchestration = { ...(ctx.state.settings?.orchestration || {}), ...(chatOrch || {}) };
    ctx.state.persistChatOrchestration = (roleTarget, nextCfg) => {
      const cur = (mode === 'project' ? node?.data?.orchestrationOverride : conv?.orchestrationOverride) || {};
      const merged = { ...cur, [roleTarget]: nextCfg };
      persistThreadPrefs(ctx, mode, node, conv, { orchestrationOverride: merged });
      if (ctx?.state) ctx.state.orchestration = { ...(ctx.state.settings?.orchestration || {}), ...merged };
    };
    ctx.state.syncHarnessContext = syncComposerContext;
    ctx.state.syncHarnessModel = (provider, modelId, _displayName, apiKeyId) => { curProvider = provider || curProvider; curModelId = modelId || curModelId; if (apiKeyId !== undefined) curApiKeyId = apiKeyId; header.syncModel(curProvider, curModelId); const th = resolveModelThinking(ctx, curProvider, curModelId); composer?.syncThinking?.(th.supportsThinking, ctx.state.thinkingLevel || th.thinkingLevel, curProvider, curModelId); syncComposerContext(); };
    ctx.state.syncLlmSwitcher?.(curProvider, curModelId, undefined, initThink, curApiKeyId);
  }
  const liveInit = trail.renderTranscript(hydrateTranscriptFolders(transcript), initialRunId, {
    isExternalActive: subagentRun?.status === 'RUNNING' || subagentRun?.status === 'QUEUED',
  }); if (initialRunId && liveInit) attachLiveStream(initialRunId, liveInit);
  taskBar = createHarnessTaskBar({ mode, nodeId: mode === 'project' ? node.id : undefined, conversationId: mode === 'impromptu' ? conv.id : undefined, ctx, readOnly: isReadOnly, onTasksChanged: (next) => { void drawer?.refreshTasks?.(next); } }); void taskBar.refresh();
  unsubTasks = subscribeHarnessTaskUpdates({ mode, workspaceId: ctx?.state?.workspaceId, nodeId: node?.id, conversationId: conv?.id, hasSharedStream: Boolean(ctx?.state?.daemonSseActive), isDisposed: () => disposed, onTaskUpdated: ({ sameNode, event }) => { const live = Array.isArray(event?.payload?.tasks) ? event.payload.tasks : null; if (sameNode) { if (live) taskBar?.setTasks?.(live); else void taskBar?.refresh?.(); } void drawer?.refreshTasks?.(sameNode ? live : null); } });
  main.append(trailNav.el, browserPane.el); if (drawer) main.append(drawer.el);
  shell.append(header.el, taskBar.el, main, footerEl); container.replaceChildren(shell);
  trailNav.scrollToBottom(false); trailNav.sync(); if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => { if (!disposed) { trailNav.scrollToBottom(false); trailNav.sync(); } }); composer?.focus?.();
}
