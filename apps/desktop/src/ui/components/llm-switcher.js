/** @fileoverview Top-bar Multi-LLM Switcher, Thinking Level pill, and Command Palette modal. */
import { openWorkspaceSwitcherModal } from './workspace-modals.js';
import { createSwitcherMenu, PROVIDER_LABELS } from './llm-switcher-menu.js';
import { saveLastModelSelection } from './harness-draft-store.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const LOCAL_PROVIDERS = new Set(['ollama', 'lm-studio', 'llama-cpp', 'vllm']);
const THINKING_LEVELS = [['auto', 'Auto'], ['off', 'Off'], ['low', 'Low'], ['medium', 'Med'], ['high', 'High']];
const PROVIDER_META = {
  gemini: ['badge-gemini', '✦'], anthropic: ['badge-anthropic', '✳'], openai: ['badge-openai', '⊕'], openrouter: ['badge-openrouter', '◈'],
  groq: ['badge-groq', '⚡'], deepseek: ['badge-deepseek', '❖'], xai: ['badge-xai', '✕'], mistral: ['badge-mistral', '▲'], together: ['badge-together', '◉'], cerebras: ['badge-cerebras', '◆'],
};
const FALLBACK_MODELS = [
  { tier: 'cloud', provider: 'gemini', modelId: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', source: 'catalog', supportsTools: true, supportsThinking: true, defaultThinkingLevel: 'auto' },
  { tier: 'cloud', provider: 'anthropic', modelId: 'claude-sonnet-4-5', displayName: 'Claude Sonnet 4.5', source: 'catalog', supportsTools: true, supportsThinking: true, defaultThinkingLevel: 'auto' },
  { tier: 'cloud', provider: 'openai', modelId: 'gpt-4.1', displayName: 'OpenAI GPT-4.1', source: 'catalog', supportsTools: true, supportsThinking: false, defaultThinkingLevel: 'off' },
  { tier: 'cloud', provider: 'openrouter', modelId: 'anthropic/claude-sonnet-4', displayName: 'OpenRouter Claude Sonnet 4', source: 'catalog', supportsTools: true, supportsThinking: true, defaultThinkingLevel: 'auto' },
  { tier: 'local', provider: 'ollama', modelId: 'qwen2.5-coder:14b', displayName: 'Ollama Qwen 2.5 Coder 14B', source: 'catalog', supportsTools: true, supportsThinking: false, defaultThinkingLevel: 'off' },
];

const metaFor = (p) => { const [badge, glyph] = PROVIDER_META[p] || ['badge-local', '⚡']; return { badge, glyph }; };
const normalizeModel = (m) => ({ ...m, tier: m.tier || (LOCAL_PROVIDERS.has(m.provider) ? 'local' : 'cloud'), displayName: m.displayName || m.name || m.modelId, source: m.source || 'catalog' });
const el = (tag, cls, text, props, css) => {
  const n = Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text != null ? { textContent: String(text) } : {}, props || {});
  return css ? (Object.assign(n.style, css), n) : n;
};
function chevronSvg() {
  const s = document.createElementNS(SVG_NS, 'svg');
  for (const [k, v] of [['width', 14], ['height', 14], ['viewBox', '0 0 24 24'], ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', 2], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round']]) s.setAttribute(k, String(v));
  const p = document.createElementNS(SVG_NS, 'path'); p.setAttribute('d', 'm6 9 6 6 6-6'); s.appendChild(p); return s;
}
function findModel(list, s) {
  const hit = list.find((m) => m.modelId === s?.activeModelId && (!s?.activeProvider || m.provider === s.activeProvider))
    || list.find((m) => m.displayName === s?.activeModel || m.modelId === s?.activeModelId);
  return hit || (s?.activeModelId ? { tier: LOCAL_PROVIDERS.has(s.activeProvider) ? 'local' : 'cloud', provider: s.activeProvider || 'gemini', modelId: s.activeModelId, displayName: s.activeModel || s.activeModelId, supportsThinking: false } : (list[0] || FALLBACK_MODELS[0]));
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
  if (ht.mode === 'project' && ht.nodeId) void ctx?.invokeIpc?.('conversation:updateNode', { nodeId: ht.nodeId, provider: m.provider, modelId: m.modelId })?.catch(onErr);
  else if (ht.mode === 'impromptu' && ht.conversationId) void ctx?.invokeIpc?.('impromptu:update', { conversationId: ht.conversationId, provider: m.provider, modelId: m.modelId })?.catch(onErr);
  ctx.state.syncHarnessModel?.(m.provider, m.modelId, m.displayName);
}

/** Mounts the topbar provider-grouped Multi-LLM Switcher, Thinking pill & popover. */
export function mountLlmSwitcher(mountEl, ctx) {
  let models = [...FALLBACK_MODELS];
  const row = el('div', 'llm-trigger-row');
  const trigger = el('button', 'llm-trigger', null, { id: 'llm-switcher-trigger', type: 'button', title: 'Switch Model or Orchestration Role' });
  const glyphEl = el('span', 'badge badge-gold mono', '✦'), labelEl = el('span', 'mono');
  trigger.append(glyphEl, labelEl, chevronSvg());
  const thinkSel = el('select', 'topbar-thinking-sel', null, { id: 'topbar-thinking-select', title: 'Thinking Level', 'aria-label': 'Thinking Level' });
  for (const [val, lbl] of THINKING_LEVELS) thinkSel.append(el('option', null, lbl, { value: val }));
  row.append(trigger, thinkSel);
  const pop = el('div', 'llm-popover is-hidden', null, { id: 'llm-switcher-popover', role: 'dialog', 'aria-label': 'Model Routing Hub' });
  mountEl.replaceChildren(row, pop);

  const syncLabel = () => {
    const cur = findModel(models, ctx?.state), meta = metaFor(cur.provider);
    glyphEl.className = `badge ${meta.badge} mono`; glyphEl.textContent = meta.glyph;
    labelEl.textContent = `${(PROVIDER_LABELS[cur.provider] || cur.provider || 'GEMINI').toUpperCase()} · ${cur.modelId}`;
    const orch = ctx?.state?.orchestration || ctx?.state?.settings?.orchestration;
    trigger.title = `Chat: ${cur.modelId} · Orch: ${orch?.orchestrator?.modelId || 'same'} · Sub: ${orch?.subAgent?.modelId || 'same'}`;
    thinkSel.disabled = !cur.supportsThinking;
    thinkSel.value = cur.supportsThinking ? (ctx?.state?.thinkingLevel || cur.defaultThinkingLevel || 'auto') : 'off';
  };
  const close = () => pop.classList.add('is-hidden');
  const updateRoleOrch = async (roleTarget, patch, toastMsg) => {
    const ch = ctx?.state?.workspaceDir ? 'settings:updateProjectOverrides' : 'settings:updateGlobal';
    const next = { ...(ctx?.state?.orchestration?.[roleTarget] || ctx?.state?.settings?.orchestration?.[roleTarget] || {}), ...patch };
    try {
      const snap = await ctx.invokeIpc(ch, { orchestration: { [roleTarget]: next } });
      if (ctx?.state) { ctx.state.settings = snap?.effective || ctx.state.settings; ctx.state.orchestration = snap?.effective?.orchestration || { ...(ctx.state.orchestration || {}), [roleTarget]: next }; }
      menu.paint(); ctx?.showToast?.(toastMsg);
    } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
  };
  const onSelectModel = async (m, roleTarget = 'active') => {
    if (roleTarget === 'orchestrator' || roleTarget === 'subAgent') {
      await updateRoleOrch(roleTarget, { provider: m.provider, modelId: m.modelId }, `${roleTarget === 'orchestrator' ? 'Orchestrator' : 'Sub-Agent'} set to ${m.provider} · ${m.modelId}`);
      close(); return;
    }
    const nextThink = m.supportsThinking ? (ctx?.state?.thinkingLevel && ctx.state.thinkingLevel !== 'off' ? ctx.state.thinkingLevel : (m.defaultThinkingLevel || 'auto')) : 'off';
    if (ctx?.state) { Object.assign(ctx.state, { activeProvider: m.provider, activeModelId: m.modelId, activeModel: m.displayName, thinkingLevel: nextThink }); saveLastModelSelection(ctx.state); }
    syncLabel(); menu.paint(); syncHarnessSelection(ctx, m); emitModelChanged(m, nextThink); close();
    ctx?.showToast?.(`Model routed to ${m.displayName}`);
  };
  const runDag = (fn) => void (async () => { try { await fn(); } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); } })();
  const finishDag = async (msg, id) => {
    close(); ctx?.showToast?.(msg); await ctx?.refreshTopTelemetry?.();
    if (ctx?.state?.activeView === 'dag') ctx?.jumpToDagNode ? ctx.jumpToDagNode(id) : await ctx?.switchView?.('dag');
  };
  const menu = createSwitcherMenu(pop, ctx, {
    onSelectModel,
    onSelectThinking: (roleTarget, thinkingLevel) => { if (roleTarget === 'orchestrator' || roleTarget === 'subAgent') void updateRoleOrch(roleTarget, { thinkingLevel }, `${roleTarget === 'orchestrator' ? 'Orchestrator' : 'Sub-Agent'} thinking set to ${thinkingLevel}`); },
    onHotSwap: () => runDag(async () => {
      const sourceNodeId = ctx?.state?.selectedNodeId;
      if (!sourceNodeId) { ctx?.showToast?.('Select a conversation node on the DAG first.', 'error'); return; }
      const cur = findModel(models, ctx?.state), res = await ctx.invokeIpc('dag:hotSwapNodeModel', { sourceNodeId, nextProvider: ctx?.state?.activeProvider || cur.provider, nextModelId: ctx?.state?.activeModelId || cur.modelId, reason: 'Unified switcher hot-swap', nextMicroTask: 'Continue execution with cognitive handoff' });
      await finishDag(`Hot-swapped ${sourceNodeId} → ${cur.displayName}`, res?.newNodeId);
    }),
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
        if (!ctx.state.activeModelId && res?.defaultModelId) {
          const def = findModel(models, { activeProvider: res.defaultProvider, activeModelId: res.defaultModelId });
          Object.assign(ctx.state, { activeProvider: res.defaultProvider || def.provider, activeModelId: res.defaultModelId, activeModel: def.displayName, thinkingLevel: def.defaultThinkingLevel || 'auto' });
        } else if (!ctx.state.activeModel || ctx.state.activeModel === ctx.state.activeModelId) {
          ctx.state.activeModel = findModel(models, ctx.state).displayName;
        }
      }
    } catch { if (!models.length) models = [...FALLBACK_MODELS]; }
    syncLabel(); menu.setModels(models);
  }
  if (ctx) ctx.refreshModels = loadAvailableModels;
  if (ctx?.state) {
    ctx.state.syncLlmSwitcher = (provider, modelId, displayName, preferredThinkingLevel) => {
      const hit = models.find((m) => m.modelId === modelId && (!provider || m.provider === provider)) || models.find((m) => m.modelId === modelId);
      const nextProv = provider || hit?.provider || ctx.state.activeProvider || 'gemini', nextId = modelId || hit?.modelId || ctx.state.activeModelId || 'gemini-2.5-pro';
      const nextThink = hit?.supportsThinking === false ? 'off' : (preferredThinkingLevel || ctx.state.thinkingLevel || hit?.defaultThinkingLevel || 'auto');
      Object.assign(ctx.state, { activeProvider: nextProv, activeModelId: nextId, activeModel: displayName || hit?.displayName || nextId, thinkingLevel: nextThink });
      saveLastModelSelection(ctx.state); syncLabel(); menu.paint();
    };
  }
  thinkSel.addEventListener('change', () => {
    const cur = findModel(models, ctx?.state), ht = ctx?.state?.activeView === 'harness' ? ctx.state.harnessTarget : null;
    if (ctx?.state) { ctx.state.thinkingLevel = thinkSel.value; saveLastModelSelection(ctx.state); }
    if (ht?.mode === 'project' && ht.nodeId) void ctx?.invokeIpc?.('conversation:updateNode', { nodeId: ht.nodeId, thinkingLevel: thinkSel.value })?.catch(() => {});
    else if (ht?.mode === 'impromptu' && ht.conversationId) void ctx?.invokeIpc?.('impromptu:update', { conversationId: ht.conversationId, thinkingLevel: thinkSel.value })?.catch(() => {});
    emitModelChanged(cur, thinkSel.value);
  });
  trigger.addEventListener('click', (ev) => { ev.stopPropagation(); if (!pop.classList.contains('is-hidden')) { close(); return; } pop.classList.remove('is-hidden'); menu.reset(); void loadAvailableModels(); menu.focusSearch(); });
  document.addEventListener('click', (ev) => { if (!mountEl.contains(ev.target)) close(); });
  window.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') close(); });
  syncLabel(); menu.setModels(models); void loadAvailableModels();
  return { syncLabel, close, loadAvailableModels };
}

/** Opens the Warm Obsidian Command Palette modal in `#modal-root`. */
export function openCommandPalette(ctx) {
  const root = document.getElementById('modal-root');
  if (!root) return;
  const bd = el('div', 'modal-backdrop'), dlg = el('div', 'modal-dialog', null, { role: 'dialog', tabIndex: -1 }); dlg.setAttribute('aria-modal', 'true');
  const head = el('div', 'modal-head'), closeBtn = el('button', 'modal-close', '×', { type: 'button', 'aria-label': 'Close' });
  head.append(el('h3', 'mono', 'Command Palette (⌘K)'), closeBtn);
  const body = el('div', 'modal-body'), search = el('input', 'input mono', null, { type: 'text', placeholder: 'Jump to perspective, conversation, or action...' }), list = el('div', 'recent-list', null, null, { maxHeight: '280px' });
  const close = () => { window.removeEventListener('keydown', onKey); bd.remove(); }, onKey = (ev) => { if (ev.key === 'Escape') close(); };
  const startImpromptu = async () => {
    try { const r = await ctx?.invokeIpc?.('impromptu:create', {}); await ctx?.refreshQuickChats?.(); if (r?.conversation?.id) await ctx?.openImpromptuHarness?.(r.conversation.id); }
    catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
  };
  const commands = [
    { label: 'Perspective: Projects & Launchpad', key: 'Ctrl+0', run: () => ctx?.switchView?.('launchpad') },
    { label: 'Perspective: Conversation Graph', key: 'Ctrl+1', run: () => ctx?.switchView?.('dag') },
    { label: 'Perspective: Code Provenance', key: 'Ctrl+2', run: () => ctx?.switchView?.('provenance') },
    { label: 'Perspective: FinOps & Hardware', key: 'Ctrl+3', run: () => ctx?.switchView?.('finops') },
    { label: 'Perspective: Vault & MCP', key: 'Ctrl+4', run: () => ctx?.switchView?.('vault') },
    { label: 'Action: Switch Workspace / Project', key: 'WS', run: () => openWorkspaceSwitcherModal(ctx) },
    { label: 'Action: Open Matrix Settings & Preferences', key: 'Ctrl+,', run: () => ctx?.openSettingsDrawer?.() },
    { label: 'Action: Automations & Macros ⚡', key: 'AUTO', run: () => ctx?.openAutomationsModal?.() },
    { label: 'Action: New Quick Impromptu Chat', key: 'CHAT', run: startImpromptu },
    ...(ctx?.state?.conversations || []).map((n) => ({ label: `Conversation: ${n.data?.label || n.id}`, key: n.data?.status || 'NODE', run: () => ctx?.openNodeHarness?.(n.id) })),
  ];
  let visible = commands;
  const paint = () => {
    const q = search.value.trim().toLowerCase();
    visible = commands.filter((c) => c.label.toLowerCase().includes(q) || c.key.toLowerCase().includes(q));
    list.replaceChildren();
    if (!visible.length) { list.appendChild(el('div', 'muted', 'No matching commands.')); return; }
    for (const cmd of visible) {
      const btn = el('button', 'recent-item', null, { type: 'button' }, { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' });
      btn.append(el('span', null, cmd.label), el('span', 'badge mono', cmd.key));
      btn.addEventListener('click', () => { close(); void cmd.run(); });
      list.appendChild(btn);
    }
  };
  search.addEventListener('input', paint);
  search.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && visible[0]) { ev.preventDefault(); close(); void visible[0].run(); } });
  closeBtn.addEventListener('click', close); bd.addEventListener('click', (ev) => { if (ev.target === bd) close(); }); window.addEventListener('keydown', onKey);
  body.append(search, list); dlg.append(head, body); bd.appendChild(dlg); root.replaceChildren(bd); paint(); search.focus();
}
