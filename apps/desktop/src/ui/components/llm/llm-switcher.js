/** @fileoverview Composer-anchored Multi-LLM Switcher, Thinking Level pill & Command Palette modal. */
import { h } from '../core/dom.js';
import { icon } from '../core/icon.js';
import { mxProviderChip } from '../core/mx-primitives.js';
import { openWorkspaceSwitcherModal } from '../modals/workspace-modals.js';
import { createSwitcherMenu, PROVIDER_LABELS } from './llm-switcher-menu.js';
import { saveLastModelSelection } from '../harness/harness-draft-store.js';
import { applyThinkingOptions, clampThinkingLevel, getSupportedThinkingLevels } from './thinking-levels.helper.js';

const LOCAL_PROVIDERS = new Set(['ollama', 'lm-studio', 'llama-cpp', 'vllm']);
const THINKING_LEVELS = [['auto', 'Auto'], ['off', 'Off'], ['low', 'Low'], ['medium', 'Med'], ['high', 'High'], ['xhigh', 'XHigh'], ['max', 'Max']];
const FALLBACK_MODELS = [
  { tier: 'cloud', provider: 'gemini', modelId: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', source: 'catalog', supportsTools: true, supportsThinking: true, defaultThinkingLevel: 'auto' },
  { tier: 'cloud', provider: 'anthropic', modelId: 'claude-sonnet-4-5', displayName: 'Claude Sonnet 4.5', source: 'catalog', supportsTools: true, supportsThinking: true, defaultThinkingLevel: 'auto' },
  { tier: 'cloud', provider: 'openai', modelId: 'gpt-4.1', displayName: 'OpenAI GPT-4.1', source: 'catalog', supportsTools: true, supportsThinking: false, defaultThinkingLevel: 'off' },
  { tier: 'cloud', provider: 'openrouter', modelId: 'anthropic/claude-sonnet-4', displayName: 'OpenRouter Claude Sonnet 4', source: 'catalog', supportsTools: true, supportsThinking: true, defaultThinkingLevel: 'auto' },
  { tier: 'local', provider: 'ollama', modelId: 'qwen2.5-coder:14b', displayName: 'Ollama Qwen 2.5 Coder 14B', source: 'catalog', supportsTools: true, supportsThinking: false, defaultThinkingLevel: 'off' },
];

const normalizeModel = (m) => ({ ...m, tier: m.tier || (LOCAL_PROVIDERS.has(m.provider) ? 'local' : 'cloud'), displayName: m.displayName || m.name || m.modelId, source: m.source || 'catalog' });
function findModel(list, s) {
  const hit = (s?.activeApiKeyId ? list.find((m) => m.modelId === s?.activeModelId && (!s?.activeProvider || m.provider === s.activeProvider) && m.apiKeyId === s.activeApiKeyId) : null)
    || list.find((m) => m.modelId === s?.activeModelId && (!s?.activeProvider || m.provider === s.activeProvider))
    || list.find((m) => m.displayName === s?.activeModel || m.modelId === s?.activeModelId);
  return hit || (s?.activeModelId ? { tier: LOCAL_PROVIDERS.has(s.activeProvider) ? 'local' : 'cloud', provider: s.activeProvider || 'gemini', modelId: s.activeModelId, displayName: s.activeModel || s.activeModelId, apiKeyId: s.activeApiKeyId || undefined, keyLabel: s.activeKeyLabel || undefined, supportsThinking: false } : (list[0] || FALLBACK_MODELS[0]));
}
function emitModelChanged(cur, thinkingLevel) {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('matrix:model-changed', { detail: { provider: cur.provider, modelId: cur.modelId, supportsThinking: Boolean(cur.supportsThinking), thinkingLevel } }));
  }
}
function syncHarnessSelection(ctx, m) {
  const ht = ctx?.state?.activeView === 'harness' ? ctx.state.harnessTarget : null;
  if (!ht) return;
  const onErr = (e) => ctx?.showToast?.(e instanceof Error ? e.message : String(e), 'error');
  if (ht.mode === 'project' && ht.nodeId) void ctx?.invokeIpc?.('conversation:updateNode', { nodeId: ht.nodeId, provider: m.provider, modelId: m.modelId, apiKeyId: m.apiKeyId ?? null })?.catch(onErr);
  else if (ht.mode === 'quick_chat' && ht.conversationId) void ctx?.invokeIpc?.('quickChat:update', { conversationId: ht.conversationId, provider: m.provider, modelId: m.modelId, apiKeyId: m.apiKeyId ?? null })?.catch(onErr);
  ctx.state.syncHarnessModel?.(m.provider, m.modelId, m.displayName, m.apiKeyId ?? null);
}

/** Mounts the provider-grouped Multi-LLM Switcher, Thinking pill & popover into `mountEl`. */
export function mountLlmSwitcher(mountEl, ctx, opts = {}) {
  let models = [...FALLBACK_MODELS];
  const chipSlot = h('span', { className: 'mx-inline-actions' });
  const trigger = h('button', {
    id: 'llm-switcher-trigger',
    className: 'mx-btn mx-btn--sm',
    type: 'button',
    title: 'Switch Model or Orchestration Role',
  }, chipSlot, icon('chevron-down', { size: 16 }));

  const thinkSel = h('select', {
    id: 'topbar-thinking-select',
    className: 'mx-select mx-mono',
    title: 'Thinking Level',
    'aria-label': 'Thinking Level',
  }, THINKING_LEVELS.map(([val, lbl]) => h('option', { value: val }, lbl)));

  const row = h('div', { className: 'mx-inline-actions' }, trigger, opts.hideThinking ? null : thinkSel);
  const pop = h('div', { id: 'llm-switcher-popover', className: 'llm-popover is-hidden', role: 'dialog', 'aria-label': 'Model Routing Hub' });
  mountEl.replaceChildren(row, pop);

  const syncLabel = () => {
    const cur = findModel(models, ctx?.state);
    const orch = ctx?.state?.orchestration || ctx?.state?.settings?.orchestration;
    const orchCfg = orch?.orchestrator;
    const showOrch = Boolean(ctx?.state?.orchestrateEnabled && orchCfg?.provider && orchCfg?.modelId);
    const shown = showOrch
      ? (models.find((m) => m.provider === orchCfg.provider && m.modelId === orchCfg.modelId && (!orchCfg.apiKeyId || m.apiKeyId === orchCfg.apiKeyId))
        || { provider: orchCfg.provider, modelId: orchCfg.modelId, supportsThinking: true, defaultThinkingLevel: 'auto', keyLabel: '' })
      : cur;
    const provLabel = (PROVIDER_LABELS[shown.provider] || shown.provider || 'GEMINI').toUpperCase();
    const provKeys = new Set(models.filter((m) => m.provider === shown.provider && m.apiKeyId).map((m) => m.apiKeyId));
    const keyTag = provKeys.size > 1 && shown.keyLabel ? ` (${shown.keyLabel})` : '';
    const chipNodes = [mxProviderChip(shown.provider, { showGateway: false, modelLabel: `${provLabel}${keyTag} · ${shown.modelId}` })];
    if (showOrch) chipNodes.push(h('span', { className: 'mx-tag' }, 'Orchestrator'));
    chipSlot.replaceChildren(...chipNodes);
    const keyDesc = cur.keyLabel ? ` (${cur.keyLabel}${cur.keyHint ? ` ${cur.keyHint}` : ''})` : '';
    trigger.title = `Executor (Chat): ${cur.provider}${keyDesc} / ${cur.modelId} · Orchestrator: ${orchCfg?.modelId || 'same'} · Sub-Agent: ${orch?.subAgent?.modelId || 'same as executor'}`;
    const thinkOpts = getSupportedThinkingLevels(shown.provider, shown.modelId, shown.supportsThinking);
    const activeThink = showOrch ? (orchCfg.thinkingLevel || 'auto') : (ctx?.state?.thinkingLevel || shown.defaultThinkingLevel || 'auto');
    applyThinkingOptions(thinkSel, thinkOpts, shown.supportsThinking ? activeThink : 'off', !shown.supportsThinking);
  };
  const close = () => pop.classList.add('is-hidden');
  const updateRoleOrch = async (roleTarget, patch, toastMsg) => {
    const next = { ...(ctx?.state?.orchestration?.[roleTarget] || ctx?.state?.settings?.orchestration?.[roleTarget] || {}), ...patch };
    const emitOrch = () => {
      if (typeof window !== 'undefined') window.dispatchEvent?.(new CustomEvent('matrix:orchestration-changed', { detail: { roleTarget, next } }));
    };
    if (typeof ctx?.state?.persistChatOrchestration === 'function') {
      ctx.state.persistChatOrchestration(roleTarget, next);
      syncLabel(); menu.paint(); emitOrch(); ctx?.showToast?.(`${toastMsg} (saved for this chat)`);
      return;
    }
    const ch = ctx?.state?.workspaceDir ? 'settings:updateProjectOverrides' : 'settings:updateGlobal';
    try {
      const snap = await ctx.invokeIpc(ch, { orchestration: { [roleTarget]: next } });
      if (ctx?.state) { ctx.state.settings = snap?.effective || ctx.state.settings; ctx.state.orchestration = snap?.effective?.orchestration || { ...(ctx.state.orchestration || {}), [roleTarget]: next }; }
      syncLabel(); menu.paint(); emitOrch(); ctx?.showToast?.(toastMsg);
    } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
  };
  const onSelectModel = async (m, roleTarget = 'active', explicitThinkingLevel) => {
    if (roleTarget === 'orchestrator' || roleTarget === 'subAgent') {
      const curRole = ctx?.state?.orchestration?.[roleTarget] || ctx?.state?.settings?.orchestration?.[roleTarget];
      const nextThink = explicitThinkingLevel || (m.supportsThinking !== false
        ? clampThinkingLevel(curRole?.thinkingLevel || m.defaultThinkingLevel || 'auto', getSupportedThinkingLevels(m.provider, m.modelId, true))
        : 'off');
      await updateRoleOrch(roleTarget, { provider: m.provider, modelId: m.modelId, apiKeyId: m.apiKeyId || undefined, thinkingLevel: nextThink }, `${roleTarget === 'orchestrator' ? 'Orchestrator' : 'Sub-Agent override'} set to ${m.provider}${m.keyLabel ? ` (${m.keyLabel})` : ''} · ${m.modelId} (${nextThink})`);
      return;
    }
    const nextThink = m.supportsThinking
      ? clampThinkingLevel(ctx?.state?.thinkingLevel && ctx.state.thinkingLevel !== 'off' ? ctx.state.thinkingLevel : (m.defaultThinkingLevel || 'auto'), getSupportedThinkingLevels(m.provider, m.modelId, true))
      : 'off';
    if (ctx?.state) { Object.assign(ctx.state, { activeProvider: m.provider, activeModelId: m.modelId, activeModel: m.displayName, activeApiKeyId: m.apiKeyId || null, activeKeyLabel: m.keyLabel || '', thinkingLevel: nextThink }); saveLastModelSelection(ctx.state); }
    syncLabel(); menu.paint(); syncHarnessSelection(ctx, m); emitModelChanged(m, nextThink);
    ctx?.showToast?.(`Model routed to ${m.displayName}${m.keyLabel ? ` (${m.keyLabel})` : ''}`);
  };
  const runDag = (fn) => void (async () => { try { await fn(); } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); } })();
  const finishDag = async (msg, id) => {
    close(); ctx?.showToast?.(msg); await ctx?.refreshTopTelemetry?.();
    if (ctx?.state?.activeView === 'dag') ctx?.jumpToDagNode ? ctx.jumpToDagNode(id) : await ctx?.switchView?.('dag');
  };
  const menu = createSwitcherMenu(pop, ctx, {
    onSelectModel,
    onForkArena: () => runDag(async () => {
      const parentNodeId = ctx?.state?.selectedNodeId;
      if (!parentNodeId) { ctx?.showToast?.('Select a conversation node on the DAG first.', 'error'); return; }
      const cur = findModel(models, ctx?.state), alt = models.find((m) => m.provider !== cur.provider) || { provider: cur.provider === 'anthropic' ? 'gemini' : 'anthropic', modelId: cur.provider === 'anthropic' ? 'gemini-2.5-pro' : 'claude-sonnet-4-5' };
      const res = await ctx.invokeIpc('dag:forkArena', { parentNodeId, contenders: [{ provider: cur.provider, modelId: cur.modelId }, { provider: alt.provider, modelId: alt.modelId }] });
      await finishDag(`Forked ${res?.forkedNodeIds?.length || 2} arena worktrees`, res?.forkedNodeIds?.[0]);
    }),
  });
  async function loadAvailableModels() {
    if (!ctx?.invokeIpc) { syncLabel(); menu.setModels(models); return; }
    try {
      const res = await ctx.invokeIpc('vault:listAvailableModels');
      const incoming = Array.isArray(res?.models) ? res.models : Array.isArray(res) ? res : [];
      models = incoming.length > 0 ? incoming.map(normalizeModel) : [...FALLBACK_MODELS];
      if (ctx?.state) {
        ctx.state.availableModels = models;
        if (ctx.state.activeApiKeyId && models.some((m) => Boolean(m.apiKeyId)) && !models.some((m) => m.apiKeyId === ctx.state.activeApiKeyId)) {
          const reconciled = findModel(models, { ...ctx.state, activeApiKeyId: null });
          Object.assign(ctx.state, {
            activeApiKeyId: reconciled?.apiKeyId || null,
            activeKeyLabel: reconciled?.keyLabel || '',
          });
        }
        const hasCurrent = Boolean(ctx.state.activeModelId) && models.some((m) => m.modelId === ctx.state.activeModelId && (!ctx.state.activeProvider || m.provider === ctx.state.activeProvider));
        if (!hasCurrent && models.length > 0) {
          const def = (res?.defaultModelId ? models.find((m) => m.modelId === res.defaultModelId && (!res?.defaultProvider || m.provider === res.defaultProvider)) : null) || models[0];
          Object.assign(ctx.state, { activeProvider: def.provider, activeModelId: def.modelId, activeModel: def.displayName, activeApiKeyId: def.apiKeyId || null, activeKeyLabel: def.keyLabel || '', thinkingLevel: def.defaultThinkingLevel || 'auto' });
          saveLastModelSelection(ctx.state);
        } else if (!ctx.state.activeModel || ctx.state.activeModel === ctx.state.activeModelId) {
          ctx.state.activeModel = findModel(models, ctx.state).displayName;
        }
      }
    } catch { if (!models.length) models = [...FALLBACK_MODELS]; }
    syncLabel(); menu.setModels(models);
    ctx?.state?.syncHarnessContext?.();
  }
  if (ctx) ctx.refreshModels = loadAvailableModels;
  if (ctx?.state) {
    ctx.state.syncLlmSwitcher = (provider, modelId, displayName, preferredThinkingLevel, apiKeyId) => {
      const hit = (apiKeyId ? models.find((m) => m.modelId === modelId && (!provider || m.provider === provider) && m.apiKeyId === apiKeyId) : null)
        || models.find((m) => m.modelId === modelId && (!provider || m.provider === provider))
        || models.find((m) => m.modelId === modelId);
      const nextProv = provider || hit?.provider || ctx.state.activeProvider || 'gemini', nextId = modelId || hit?.modelId || ctx.state.activeModelId || 'gemini-2.5-pro';
      const nextThink = hit?.supportsThinking === false
        ? 'off'
        : clampThinkingLevel(preferredThinkingLevel || ctx.state.thinkingLevel || hit?.defaultThinkingLevel || 'auto', getSupportedThinkingLevels(nextProv, nextId, true));
      Object.assign(ctx.state, { activeProvider: nextProv, activeModelId: nextId, activeModel: displayName || hit?.displayName || nextId, activeApiKeyId: apiKeyId || hit?.apiKeyId || null, activeKeyLabel: hit?.keyLabel || '', thinkingLevel: nextThink });
      saveLastModelSelection(ctx.state); syncLabel(); menu.paint();
    };
  }
  thinkSel.addEventListener('change', () => {
    const cur = findModel(models, ctx?.state), ht = ctx?.state?.activeView === 'harness' ? ctx.state.harnessTarget : null;
    if (ctx?.state) { ctx.state.thinkingLevel = thinkSel.value; saveLastModelSelection(ctx.state); }
    if (ht?.mode === 'project' && ht.nodeId) void ctx?.invokeIpc?.('conversation:updateNode', { nodeId: ht.nodeId, thinkingLevel: thinkSel.value })?.catch(() => {});
    else if (ht?.mode === 'quick_chat' && ht.conversationId) void ctx?.invokeIpc?.('quickChat:update', { conversationId: ht.conversationId, thinkingLevel: thinkSel.value })?.catch(() => {});
    emitModelChanged(cur, thinkSel.value);
  });
  trigger.addEventListener('click', (ev) => { ev.stopPropagation(); if (!pop.classList.contains('is-hidden')) { close(); return; } pop.classList.remove('is-hidden'); menu.reset(); menu.setRoleTarget?.(ctx?.state?.orchestrateEnabled ? 'orchestrator' : 'active'); void loadAvailableModels(); menu.focusSearch(); });
  const onOrchChanged = () => syncLabel();
  const onOrchestrationChanged = () => { syncLabel(); menu.paint(); };
  const onDocClick = (ev) => { if (!mountEl.contains(ev.target)) close(); };
  const onKeyDown = (ev) => { if (ev.key === 'Escape') close(); };
  if (typeof window !== 'undefined') {
    window.addEventListener?.('matrix:orchestrate-changed', onOrchChanged);
    window.addEventListener?.('matrix:orchestration-changed', onOrchestrationChanged);
  }
  document.addEventListener?.('click', onDocClick);
  if (typeof window !== 'undefined') window.addEventListener?.('keydown', onKeyDown);
  const dispose = () => {
    if (typeof window !== 'undefined') {
      window.removeEventListener?.('matrix:orchestrate-changed', onOrchChanged);
      window.removeEventListener?.('matrix:orchestration-changed', onOrchestrationChanged);
      window.removeEventListener?.('keydown', onKeyDown);
    }
    document.removeEventListener?.('click', onDocClick);
  };
  syncLabel(); menu.setModels(models); void loadAvailableModels();
  return { syncLabel, close, loadAvailableModels, dispose };
}

/** Legacy Command Palette fallback (delegates to modal-root dialog). */
export function openCommandPalette(ctx) {
  const root = document.getElementById('modal-root');
  if (!root) return;
  const search = h('input', { className: 'mx-input mx-mono', type: 'text', placeholder: 'Jump to perspective, conversation, or action...' });
  const list = h('div', { className: 'mx-tools-pane' });
  const close = () => { window.removeEventListener('keydown', onKey); bd.remove(); };
  const onKey = (ev) => { if (ev.key === 'Escape') close(); };
  const closeBtn = h('button', { className: 'mx-icon-btn', type: 'button', 'aria-label': 'Close', onClick: close }, icon('close', { size: 16 }));
  const bd = h('div', { className: 'mx-scrim-backdrop', onClick: (ev) => { if (ev.target === bd) close(); } },
    h('div', { className: 'mx-dialog', role: 'dialog', tabIndex: -1, 'aria-modal': 'true' },
      h('div', { className: 'mx-dialog-head' }, h('h3', { className: 'mx-sec-title' }, 'Command Palette'), closeBtn),
      h('div', { className: 'mx-dialog-body' }, search, list),
    ),
  );
  const commands = [
    { label: 'Home', key: 'Ctrl+0', run: () => ctx?.switchView?.('launchpad') },
    { label: 'Conversation Graph', key: 'Ctrl+1', run: () => ctx?.switchView?.('dag') },
    { label: 'Code Provenance', key: 'Ctrl+2', run: () => ctx?.switchView?.('provenance') },
    { label: 'Usage & Hardware', key: 'Ctrl+3', run: () => ctx?.switchView?.('finops') },
    { label: 'Tools & Customizations', key: 'Ctrl+4', run: () => ctx?.switchView?.('vault') },
    { label: 'Switch Project', key: 'WS', run: () => openWorkspaceSwitcherModal(ctx) },
    { label: 'Settings', key: 'Ctrl+,', run: () => ctx?.openSettingsDrawer?.() },
    { label: 'Automations', key: 'AUTO', run: () => ctx?.openAutomationsModal?.() },
    ...(ctx?.state?.conversations || []).map((n) => ({ label: `Conversation: ${n.data?.label || n.id}`, key: n.data?.status || 'NODE', run: () => ctx?.openNodeHarness?.(n.id) })),
  ];
  let visible = commands;
  const paint = () => {
    const q = search.value.trim().toLowerCase();
    visible = commands.filter((c) => c.label.toLowerCase().includes(q) || c.key.toLowerCase().includes(q));
    list.replaceChildren(...(visible.length ? visible.map((cmd) => h('button', {
      className: 'mx-list-row',
      type: 'button',
      onClick: () => { close(); void cmd.run(); },
    }, h('span', null, cmd.label), h('span', { className: 'mx-tag' }, cmd.key))) : [h('div', { className: 'mx-small' }, 'No matching commands.')]));
  };
  search.addEventListener('input', paint);
  search.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && visible[0]) { ev.preventDefault(); close(); void visible[0].run(); } });
  window.addEventListener('keydown', onKey);
  root.replaceChildren(bd);
  paint();
  search.focus();
}
