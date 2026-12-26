/** @fileoverview Pure helper utilities for `node-harness.view.js` (stats aggregation, entry mapping, slash commands, live task sync). */
import { openDaemonEventStream } from '../components/core/auth-client.js';

const posNum = (a, b) => (Number(a) > 0 ? Number(a) : Number(b) > 0 ? Number(b) : 0);

export const sumTx = (list) => (list || []).reduce((a, t) => {
  const tc = (Array.isArray(t?.events) ? [...t.events].reverse().find((e) => e?.eventType === 'turn_completed' || (e?.eventType === 'status' && e?.payload?.streamEventType === 'turn_completed'))?.payload : null) || {};
  return {
    cost: a.cost + Number(t.costUsd || tc.costUsd || 0),
    tokens: a.tokens + posNum(t.tokens ?? t.totalTokens, tc.totalTokens),
    inTok: a.inTok + posNum(t.inputTokens, tc.inputTokens),
    outTok: a.outTok + posNum(t.outputTokens, tc.outputTokens),
    cachedRead: a.cachedRead + posNum(t.cachedReadTokens, tc.cachedReadTokens),
    cachedWrite: a.cachedWrite + posNum(t.cachedWriteTokens, tc.cachedWriteTokens),
    inCost: a.inCost + Number(t.inputCostUsd || tc.inputCostUsd || 0),
    outCost: a.outCost + Number(t.outputCostUsd || tc.outputCostUsd || 0),
  };
}, { cost: 0, tokens: 0, inTok: 0, outTok: 0, cachedRead: 0, cachedWrite: 0, inCost: 0, outCost: 0 });

export const userEntry = (input, provider, modelId, id, turnIndex) => ({
  id, turnIndex, content: input.prompt, provider, modelId,
  skills: input.skillNames, files: input.filePaths, folders: input.folderPaths,
  mcpTools: input.mcpServerIds, attachments: input.attachments, createdAt: new Date().toISOString(),
});

/** Dispatches slash commands (`/archive`, `/model`, `/compact`, `/branch`) in the Harness composer. */
export async function handleHarnessSlashCommand({ command, args, mode, node, curProvider, curModelId, ctx, handleArchive, reloadTx }) {
  try {
    if (command === 'archive') { await handleArchive(); return; }
    if (command === 'model') { document.getElementById('llm-switcher-trigger')?.click(); return; }
    if (command === 'compact' && mode === 'project') {
      const focus = typeof args === 'string' && args.trim() ? args.trim() : undefined;
      const res = await ctx.invokeIpc('conversation:compactNode', { nodeId: node.id, ...(focus ? { focus } : {}) });
      ctx?.showToast?.(`Compacted ${res.compactedTurns} turn(s)${focus ? ` (focus: ${focus})` : ''}`);
      await reloadTx();
      return;
    }
    if (command === 'branch' && mode === 'project') {
      const title = args || `${node.data?.label || node.id} · Branch`;
      const res = await ctx.invokeIpc('conversation:createNode', {
        title, phase: node.data?.phase || 'EXECUTE', groupId: node.data?.groupId || null,
        parentNodeId: node.id, provider: curProvider, modelId: curModelId, apiKeyId: node.data?.activeApiKeyId ?? ctx?.state?.activeApiKeyId ?? null,
      });
      ctx?.showToast?.(`Branched "${title}"`);
      if (res?.node?.id) await ctx?.openNodeHarness?.(res.node.id);
    }
  } catch (err) {
    ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
  }
}

/** Subscribes to live `task.updated` daemon SSE/window events scoped to the active harness target. */
export function subscribeHarnessTaskUpdates({ mode, workspaceId, nodeId, conversationId, hasSharedStream = false, isDisposed, onTaskUpdated }) {
  const handle = (evt) => {
    if (isDisposed?.()) return;
    const data = evt?.detail ?? evt;
    if (!data || typeof data !== 'object' || (data.topic && data.topic !== 'task.updated')) return;
    const p = data.payload && typeof data.payload === 'object' ? data.payload : {};
    if (p.mode && p.mode !== mode) return;
    if (mode === 'project') {
      if (data.workspaceId && workspaceId && data.workspaceId !== workspaceId) return;
      onTaskUpdated?.({ sameNode: !p.nodeId || p.nodeId === nodeId, event: data });
    } else {
      if (p.conversationId && conversationId && p.conversationId !== conversationId) return;
      onTaskUpdated?.({ sameNode: true, event: data });
    }
  };
  const closeSse = hasSharedStream ? null : openDaemonEventStream(handle, ['task.updated']);
  const onWin = (ev) => handle(ev?.detail);
  const hasWin = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
  if (hasWin) { window.addEventListener('matrix:task-updated', onWin); window.addEventListener('matrix:daemon-event', onWin); }
  return () => {
    try { closeSse?.(); } catch { /* ignore */ }
    if (hasWin && typeof window.removeEventListener === 'function') {
      window.removeEventListener('matrix:task-updated', onWin); window.removeEventListener('matrix:daemon-event', onWin);
    }
  };
}

/** Resolves initial thinking level prioritizing thread-persisted value, then shell state, then model default. */
export function resolveInitialThreadThinking(ctx, mode, node, conv, provider, modelId, fallbackResolve) {
  const threadThink = mode === 'project' ? node?.data?.thinkingLevel : conv?.thinkingLevel;
  if (threadThink && threadThink !== 'auto') return threadThink;
  if (ctx?.state?.thinkingLevel && ctx.state.thinkingLevel !== 'auto') return ctx.state.thinkingLevel;
  return fallbackResolve(ctx, provider, modelId).thinkingLevel;
}

/** Resolves the model displayed in the Node Harness header and context pill (Orchestrator when enabled & configured). */
export function resolveEffectiveHarnessModel({ ctx, mode, node, conv, baseProvider, baseModelId, orchestrateEnabled }) {
  const isOrchOn = Boolean(orchestrateEnabled);
  const chatOrch = mode === 'project' ? node?.data?.orchestrationOverride : conv?.orchestrationOverride;
  const orchCfg = ctx?.state?.orchestration?.orchestrator || chatOrch?.orchestrator || ctx?.state?.settings?.orchestration?.orchestrator;
  if (isOrchOn && orchCfg?.provider && orchCfg?.modelId) {
    return { provider: orchCfg.provider, modelId: orchCfg.modelId, isOrchestrator: true };
  }
  return { provider: baseProvider, modelId: baseModelId, isOrchestrator: isOrchOn };
}

/** Extracts the last actual prompt token count reported in a transcript. */
export function extractLastPromptTokensFromTx(entries) {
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
}

/** Binds Node Harness window listeners and returns an unsubscribe callback. */
export function bindHarnessWindowEvents({ onModelChanged, onOrchestrateChanged, onOrchestrationChanged }) {
  window.addEventListener('matrix:model-changed', onModelChanged);
  window.addEventListener('matrix:orchestrate-changed', onOrchestrateChanged);
  window.addEventListener('matrix:orchestration-changed', onOrchestrationChanged);
  return () => {
    window.removeEventListener('matrix:model-changed', onModelChanged);
    window.removeEventListener('matrix:orchestrate-changed', onOrchestrateChanged);
    window.removeEventListener('matrix:orchestration-changed', onOrchestrationChanged);
  };
}

/** Persists per-thread thinking level or orchestrate toggle back to SQLite. */
export function persistThreadPrefs(ctx, mode, node, conv, patch) {
  if (!patch || typeof patch !== 'object') return;
  if (mode === 'project' && node?.id) {
    node.data = { ...(node.data || {}), ...patch };
    void ctx?.invokeIpc?.('conversation:updateNode', { nodeId: node.id, ...patch })?.catch(() => {});
  } else if (mode === 'quick_chat' && conv?.id) {
    Object.assign(conv, patch);
    void ctx?.invokeIpc?.('quickChat:update', { conversationId: conv.id, ...patch })?.catch(() => {});
  }
}
