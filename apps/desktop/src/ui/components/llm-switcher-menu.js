/** @fileoverview Provider-grouped submenu & flyout renderer for the top-bar Multi-LLM Switcher. */

export const PROVIDER_ORDER = ['anthropic', 'openai', 'gemini', 'openrouter', 'groq', 'deepseek', 'xai', 'mistral', 'together', 'cerebras', 'ollama', 'lm-studio', 'llama-cpp', 'vllm'];
export const PROVIDER_LABELS = {
  anthropic: 'Anthropic', openai: 'OpenAI', gemini: 'Gemini', openrouter: 'OpenRouter',
  groq: 'Groq', deepseek: 'DeepSeek', xai: 'xAI', mistral: 'Mistral', together: 'Together', cerebras: 'Cerebras',
  ollama: 'Ollama', 'lm-studio': 'LM Studio', 'llama-cpp': 'llama.cpp', vllm: 'vLLM',
};
export const PROVIDER_COLORS = {
  anthropic: '#D97757', openai: '#10A37F', gemini: '#4285F4', openrouter: '#A855F7',
  groq: '#F97316', deepseek: '#3B82F6', xai: '#E2E8F0', mistral: '#F59E0B', together: '#2DD4BF', cerebras: '#F472B6',
  ollama: '#F59E0B', 'lm-studio': '#38BDF8', 'llama-cpp': '#94A3B8', vllm: '#22D3EE',
};
const ROLE_TARGETS = [['active', 'Active Chat'], ['orchestrator', 'Orchestrator'], ['subAgent', 'Sub-Agent']];
const THINKING_LEVELS = [['auto', 'Auto'], ['off', 'Off'], ['low', 'Low'], ['medium', 'Med'], ['high', 'High']];

const el = (tag, cls, text, props, css) => {
  const n = Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text != null ? { textContent: String(text) } : {}, props || {});
  if (css) Object.assign(n.style, css);
  return n;
};

function targetModelFor(roleTarget, state) {
  const orch = state?.orchestration || state?.settings?.orchestration;
  if (roleTarget === 'orchestrator') return orch?.orchestrator || state?.defaultRoles?.planner || { provider: state?.activeProvider || 'gemini', modelId: state?.activeModelId || '' };
  if (roleTarget === 'subAgent') return orch?.subAgent || state?.defaultRoles?.coder || { provider: state?.activeProvider || 'gemini', modelId: state?.activeModelId || '' };
  return { provider: state?.activeProvider || 'gemini', modelId: state?.activeModelId || '' };
}

function buildModelItem(m, curTarget, showProviderBadge, onSelect) {
  const isAct = m.modelId === curTarget.modelId && m.provider === curTarget.provider;
  const item = el('button', `llm-flyout-item${isAct ? ' is-active' : ''}`, null, { type: 'button' });
  const left = el('div', null, null, null, { minWidth: '0', flex: '1' });
  const top = el('div', null, null, null, { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' });
  top.append(el('span', null, m.displayName || m.modelId, null, { fontSize: '12px', fontWeight: '600' }));
  if (showProviderBadge) top.append(el('span', 'badge mono', PROVIDER_LABELS[m.provider] || m.provider));
  const ctxLbl = m.contextWindow ? ` · ${Math.round(Number(m.contextWindow) / 1000)}k` : '';
  left.append(top, el('div', 'muted mono', `${m.modelId}${ctxLbl}`, null, { fontSize: '10.5px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }));

  const right = el('div', 'wb-chip-row', null, null, { flexShrink: '0', alignItems: 'center' });
  if (m.supportsThinking) right.append(el('span', 'badge badge-openrouter mono', 'thinking'));
  if (m.isLoadedInVram) right.append(el('span', 'badge badge-local mono', 'VRAM'));
  if (isAct) right.append(el('span', 'mono', '✓', null, { color: 'var(--accent-primary)', fontWeight: '700', fontSize: '12px' }));
  item.append(left, right);
  item.addEventListener('click', (ev) => { ev.stopPropagation(); onSelect(m); });
  return item;
}

/** Creates and manages the provider-grouped popover body and nested flyout menu. */
export function createSwitcherMenu(pop, ctx, { onSelectModel, onSelectThinking, onHotSwap, onForkArena }) {
  let models = [], roleTarget = 'active', query = '', hoveredProv = null, pinnedProvider = null, closeTimer = null;
  const cancelClose = () => { if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; } };
  const scheduleClose = () => { cancelClose(); closeTimer = setTimeout(() => { if (!pinnedProvider) hideFlyout(); }, 220); };

  const head = el('div', 'modal-head');
  const fbBadge = el('span', 'mono muted', 'Auto-Fallback: ON • ESC', null, { fontSize: '10.5px' });
  head.append(el('h3', 'mono', 'Model Routing Hub'), fbBadge);

  const roleWrap = el('div', 'llm-role-bar');
  const roleTabs = el('div', 'subtab-bar');
  const roleBtns = new Map();
  const roleMetaRow = el('div', null, null, null, { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' });
  const roleHint = el('div', 'llm-role-hint mono');
  const roleThinkWrap = el('label', 'muted mono', null, null, { display: 'none', alignItems: 'center', gap: '4px', fontSize: '10.5px', flexShrink: '0' });
  const roleThinkSel = el('select', 'topbar-thinking-sel', null, { title: 'Default Thinking Mode', 'aria-label': 'Role Default Thinking Mode' });
  for (const [val, lbl] of THINKING_LEVELS) roleThinkSel.append(el('option', null, lbl, { value: val }));
  roleThinkSel.addEventListener('click', (ev) => ev.stopPropagation());
  roleThinkSel.addEventListener('change', (ev) => { ev.stopPropagation(); onSelectThinking?.(roleTarget, roleThinkSel.value); });
  roleThinkWrap.append(el('span', null, 'Think:'), roleThinkSel);
  roleMetaRow.append(roleHint, roleThinkWrap);
  roleWrap.append(roleTabs, roleMetaRow);

  const searchWrap = el('div', 'llm-search-wrap');
  const search = el('input', 'input mono', null, { type: 'text', placeholder: 'Search enabled models across providers...' });
  searchWrap.append(search);

  const bodyList = el('div', 'llm-provider-list');
  const flyout = el('div', 'llm-submenu-flyout is-hidden');

  const footer = el('div', 'llm-switcher-footer');
  const hotSwapBtn = el('button', 'btn btn-primary btn-sm', '⚡ Hot-Swap', { type: 'button' });
  const arenaBtn = el('button', 'btn btn-sm', '⚔️ Fork Arena', { type: 'button' });
  footer.append(hotSwapBtn, arenaBtn);

  pop.append(head, roleWrap, searchWrap, bodyList, flyout, footer);

  const hideFlyout = () => {
    cancelClose();
    hoveredProv = null;
    flyout.classList.add('is-hidden');
    for (const r of bodyList.querySelectorAll('.llm-provider-row')) r.classList.remove('is-hovered');
  };

  const showFlyout = (prov, provModels, rowEl) => {
    cancelClose();
    hoveredProv = prov;
    const curTarget = targetModelFor(roleTarget, ctx?.state);
    for (const r of bodyList.querySelectorAll('.llm-provider-row')) r.classList.toggle('is-hovered', r === rowEl);

    const flyHead = el('div', 'llm-flyout-head');
    flyHead.append(el('span', null, `${PROVIDER_LABELS[prov] || prov} Models`), el('span', 'muted mono', `${provModels.length} enabled`));
    flyout.replaceChildren(flyHead, ...provModels.map((m) => buildModelItem(m, curTarget, false, (sel) => {
      pinnedProvider = null;
      hideFlyout();
      onSelectModel(sel, roleTarget);
    })));
    flyout.classList.remove('is-hidden', 'flip-left');
    const popRect = pop.getBoundingClientRect();
    const rowRect = rowEl.getBoundingClientRect();
    const relTop = rowRect.top - popRect.top;
    const maxTop = Math.max(8, window.innerHeight - popRect.top - 240);
    flyout.style.top = `${Math.max(8, Math.min(relTop - 4, maxTop))}px`;
    if (popRect.right + 350 > window.innerWidth) flyout.classList.add('flip-left');
  };

  const paint = () => {
    const s = ctx?.state?.settings || {};
    fbBadge.textContent = `Auto-Fallback: ${(s.autoFallbackEnabled ?? true) ? 'ON' : 'OFF'} • ESC`;
    const curTarget = targetModelFor(roleTarget, ctx?.state);
    const lbl = ROLE_TARGETS.find(([id]) => id === roleTarget)?.[1] || 'Active';
    roleHint.textContent = `${lbl}: ${curTarget.provider || '—'} / ${curTarget.modelId || 'unset'}`;
    const isRole = roleTarget === 'orchestrator' || roleTarget === 'subAgent';
    roleThinkWrap.style.display = isRole ? 'flex' : 'none';
    if (isRole) roleThinkSel.value = curTarget.thinkingLevel || 'auto';
    for (const [id, b] of roleBtns) b.classList.toggle('is-active', id === roleTarget);

    const q = query.trim().toLowerCase();
    bodyList.replaceChildren();
    if (q) {
      hideFlyout();
      const hits = models.filter((m) => `${m.provider} ${m.modelId} ${m.displayName}`.toLowerCase().includes(q));
      if (!hits.length) { bodyList.append(el('div', 'muted mono', 'No matching enabled models.', null, { fontSize: '11px', padding: '8px 4px' })); return; }
      for (const m of hits) bodyList.append(buildModelItem(m, curTarget, true, (sel) => onSelectModel(sel, roleTarget)));
      return;
    }

    const grouped = new Map();
    for (const m of models) {
      if (!grouped.has(m.provider)) grouped.set(m.provider, []);
      grouped.get(m.provider).push(m);
    }
    const orderedProvs = [...PROVIDER_ORDER.filter((p) => grouped.has(p)), ...[...grouped.keys()].filter((p) => !PROVIDER_ORDER.includes(p))];
    if (!orderedProvs.length) {
      hideFlyout();
      bodyList.append(el('div', 'muted mono', 'No enabled models. Enable models in Vault (Ctrl+4).', null, { fontSize: '11px', padding: '8px 4px' }));
      return;
    }

    for (const prov of orderedProvs) {
      const provModels = grouped.get(prov);
      const isProvActive = curTarget.provider === prov;
      const row = el('button', `llm-provider-row${isProvActive ? ' is-active' : ''}${hoveredProv === prov ? ' is-hovered' : ''}`, null, { type: 'button' });
      const left = el('div', 'llm-prov-left');
      left.append(el('span', 'llm-prov-dot', null, null, { background: PROVIDER_COLORS[prov] || '#94A3B8' }), el('span', null, PROVIDER_LABELS[prov] || prov, null, { fontWeight: '600' }));
      const right = el('div', 'llm-prov-right');
      if (isProvActive) right.append(el('span', 'mono', '●', null, { color: 'var(--accent-primary)', fontSize: '10px' }));
      right.append(el('span', 'llm-count-pill mono', String(provModels.length)), el('span', 'muted', '▸'));
      row.append(left, right);
      row.addEventListener('mouseenter', () => {
        cancelClose();
        if (pinnedProvider && pinnedProvider !== prov) pinnedProvider = prov;
        showFlyout(prov, provModels, row);
      });
      row.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (pinnedProvider === prov) { pinnedProvider = null; hideFlyout(); return; }
        pinnedProvider = prov;
        showFlyout(prov, provModels, row);
      });
      bodyList.append(row);
    }
  };

  for (const [id, lbl] of ROLE_TARGETS) {
    const b = el('button', `subtab-btn${id === roleTarget ? ' is-active' : ''}`, lbl, { type: 'button' });
    b.addEventListener('click', (ev) => { ev.stopPropagation(); roleTarget = id; pinnedProvider = null; hideFlyout(); paint(); });
    roleBtns.set(id, b);
    roleTabs.append(b);
  }

  search.addEventListener('input', () => { query = search.value; pinnedProvider = null; paint(); });
  flyout.addEventListener('mouseenter', cancelClose);
  flyout.addEventListener('mouseleave', scheduleClose);
  pop.addEventListener('mouseleave', scheduleClose);
  hotSwapBtn.addEventListener('click', onHotSwap);
  arenaBtn.addEventListener('click', onForkArena);

  return {
    setModels: (next) => { models = Array.isArray(next) ? next : []; paint(); },
    paint,
    reset: () => { query = ''; search.value = ''; pinnedProvider = null; hideFlyout(); paint(); },
    focusSearch: () => search.focus(),
  };
}
