/** @fileoverview Provider-grouped submenu & flyout renderer for the Multi-LLM Switcher. */
import { h } from './dom.js';
import { icon } from './icon.js';
import { providerToken } from './provider.js';
import { mxButton, mxProviderChip, mxSegmented } from './mx-primitives.js';

export const PROVIDER_ORDER = ['anthropic', 'openai', 'gemini', 'openrouter', 'groq', 'deepseek', 'xai', 'mistral', 'together', 'cerebras', 'ollama', 'lm-studio', 'llama-cpp', 'vllm'];
export const PROVIDER_LABELS = {
  anthropic: 'Anthropic', openai: 'OpenAI', gemini: 'Gemini', openrouter: 'OpenRouter',
  groq: 'Groq', deepseek: 'DeepSeek', xai: 'xAI', mistral: 'Mistral', together: 'Together', cerebras: 'Cerebras',
  ollama: 'Ollama', 'lm-studio': 'LM Studio', 'llama-cpp': 'llama.cpp', vllm: 'vLLM',
};
const ROLE_TARGETS = [['active', 'Active Chat'], ['orchestrator', 'Orchestrator'], ['subAgent', 'Sub-Agent']];
const THINKING_LEVELS = [['auto', 'Auto'], ['off', 'Off'], ['low', 'Low'], ['medium', 'Med'], ['high', 'High']];

function targetModelFor(roleTarget, state) {
  const orch = state?.orchestration || state?.settings?.orchestration;
  if (roleTarget === 'orchestrator') return orch?.orchestrator || state?.defaultRoles?.planner || { provider: state?.activeProvider || 'gemini', modelId: state?.activeModelId || '' };
  if (roleTarget === 'subAgent') return orch?.subAgent || state?.defaultRoles?.coder || { provider: state?.activeProvider || 'gemini', modelId: state?.activeModelId || '' };
  return { provider: state?.activeProvider || 'gemini', modelId: state?.activeModelId || '' };
}

function buildModelItem(m, curTarget, showProviderBadge, onSelect) {
  const isAct = m.modelId === curTarget.modelId && m.provider === curTarget.provider;
  const ctxLbl = m.contextWindow ? ` · ${Math.round(Number(m.contextWindow) / 1000)}k` : '';
  return h('button', {
    className: `llm-flyout-item${isAct ? ' is-active' : ''}`,
    type: 'button',
    onClick: (ev) => { ev.stopPropagation(); onSelect(m); },
  },
    h('div', { className: 'llm-flyout-main' },
      h('div', { className: 'mx-tool-meta' },
        h('strong', null, m.displayName || m.modelId),
        showProviderBadge ? mxProviderChip(m.provider, { showGateway: false, compact: true }) : null,
      ),
      h('div', { className: 'mx-meta-line llm-flyout-sub' },
        h('span', { className: 'llm-flyout-id' }, m.modelId),
        ctxLbl ? h('span', { className: 'llm-flyout-ctx' }, ctxLbl) : null,
      ),
    ),
    h('div', { className: 'mx-inline-actions' },
      m.supportsThinking ? h('span', { className: 'mx-tag' }, 'thinking') : null,
      m.isLoadedInVram ? h('span', { className: 'mx-tag', dataset: { tone: 'ok' } }, 'VRAM') : null,
      isAct ? icon('done', { size: 16 }) : null,
    ),
  );
}

/** Creates and manages the provider-grouped popover body and nested flyout menu. */
export function createSwitcherMenu(pop, ctx, { onSelectModel, onSelectThinking, onHotSwap, onForkArena }) {
  let models = [], roleTarget = 'active', query = '', hoveredProv = null, pinnedProvider = null, closeTimer = null;
  const cancelClose = () => { if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; } };
  const scheduleClose = () => { cancelClose(); closeTimer = setTimeout(() => { if (!pinnedProvider) hideFlyout(); }, 220); };

  const fbBadge = h('span', { className: 'mx-meta-line' }, 'Auto-Fallback: ON · ESC');
  const head = h('div', { className: 'llm-pop-head' }, h('h3', { className: 'mx-sec-title' }, 'Model Routing Hub'), fbBadge);

  const roleHint = h('div', { className: 'llm-role-hint mx-mono' });
  const roleThinkSel = h('select', {
    className: 'mx-select mx-mono',
    title: 'Default Thinking Mode',
    'aria-label': 'Role Default Thinking Mode',
    onClick: (ev) => ev.stopPropagation(),
    onChange: (ev) => { ev.stopPropagation(); onSelectThinking?.(roleTarget, roleThinkSel.value); },
  }, THINKING_LEVELS.map(([val, lbl]) => h('option', { value: val }, lbl)));
  const roleThinkWrap = h('label', { className: 'mx-inline-actions', hidden: true }, h('span', { className: 'mx-small' }, 'Think:'), roleThinkSel);

  const roleBtns = new Map();
  const roleTabs = mxSegmented({
    ariaLabel: 'Routing role',
    value: roleTarget,
    items: ROLE_TARGETS,
    onChange: (id) => { roleTarget = id; pinnedProvider = null; hideFlyout(); paint(); },
  });
  roleTabs.querySelectorAll?.('button')?.forEach((b, idx) => {
    const id = ROLE_TARGETS[idx]?.[0];
    if (id) roleBtns.set(id, b);
  });

  const roleWrap = h('div', { className: 'llm-role-bar' },
    roleTabs,
    h('div', { className: 'mx-tool-head' }, roleHint, roleThinkWrap),
  );

  const search = h('input', {
    className: 'mx-input mx-mono',
    type: 'text',
    placeholder: 'Search enabled models across providers...',
    onInput: () => { query = search.value; pinnedProvider = null; paint(); },
  });
  const searchWrap = h('div', { className: 'llm-search-wrap' }, search);
  const bodyList = h('div', { className: 'llm-provider-list' });
  const flyout = h('div', { className: 'llm-submenu-flyout is-hidden' });
  const footer = h('div', { className: 'llm-switcher-footer' },
    mxButton({ label: 'Fork Arena', iconName: 'split', variant: 'primary', size: 'sm', onClick: onForkArena }),
  );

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

    flyout.replaceChildren(
      h('div', { className: 'llm-flyout-head' },
        h('span', null, `${PROVIDER_LABELS[prov] || prov} Models`),
        h('span', { className: 'mx-meta-line' }, `${provModels.length} enabled`),
      ),
      ...provModels.map((m) => buildModelItem(m, curTarget, false, (sel) => {
        pinnedProvider = null;
        hideFlyout();
        onSelectModel(sel, roleTarget);
      })),
    );
    flyout.classList.remove('is-hidden', 'flip-left');
    const popRect = pop.getBoundingClientRect();
    const rowRect = rowEl.getBoundingClientRect();
    const margin = 12;
    flyout.style.maxHeight = `${Math.min(340, window.innerHeight - margin * 2)}px`;
    const flyHeight = flyout.offsetHeight || 260;
    // Clamp in viewport space so the flyout never runs off the top or bottom edge.
    const viewportTop = Math.max(margin, Math.min(rowRect.top - 4, window.innerHeight - flyHeight - margin));
    flyout.style.top = `${viewportTop - popRect.top - (pop.clientTop || 0)}px`;
    if (popRect.right + 340 > window.innerWidth) flyout.classList.add('flip-left');
  };

  const paint = () => {
    const s = ctx?.state?.settings || {};
    fbBadge.textContent = `Auto-Fallback: ${(s.autoFallbackEnabled ?? true) ? 'ON' : 'OFF'} · ESC`;
    const curTarget = targetModelFor(roleTarget, ctx?.state);
    const lbl = ROLE_TARGETS.find(([id]) => id === roleTarget)?.[1] || 'Active';
    roleHint.textContent = `${lbl}: ${curTarget.provider || '—'} / ${curTarget.modelId || 'unset'}`;
    const isRole = roleTarget === 'orchestrator' || roleTarget === 'subAgent';
    roleThinkWrap.hidden = !isRole;
    if (isRole) roleThinkSel.value = curTarget.thinkingLevel || 'auto';
    for (const [id, b] of roleBtns) b.classList?.toggle?.('is-active', id === roleTarget);

    const q = query.trim().toLowerCase();
    bodyList.replaceChildren();
    if (q) {
      hideFlyout();
      const hits = models.filter((m) => `${m.provider} ${m.modelId} ${m.displayName}`.toLowerCase().includes(q));
      if (!hits.length) { bodyList.append(h('div', { className: 'mx-small' }, 'No matching enabled models.')); return; }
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
      bodyList.append(h('div', { className: 'mx-small' }, 'No enabled models. Enable models in Keys (Ctrl+7).'));
      return;
    }

    for (const prov of orderedProvs) {
      const provModels = grouped.get(prov);
      const isProvActive = curTarget.provider === prov;
      const tok = providerToken(prov);
      const row = h('button', {
        className: `llm-provider-row${isProvActive ? ' is-active' : ''}${hoveredProv === prov ? ' is-hovered' : ''}`,
        type: 'button',
        vars: tok.cssVar ? { 'mx-spine': `var(${tok.cssVar})` } : null,
        onMouseenter: () => { cancelClose(); if (pinnedProvider && pinnedProvider !== prov) pinnedProvider = prov; showFlyout(prov, provModels, row); },
        onClick: (ev) => {
          ev.stopPropagation();
          if (pinnedProvider === prov) { pinnedProvider = null; hideFlyout(); return; }
          pinnedProvider = prov;
          showFlyout(prov, provModels, row);
        },
      },
        h('div', { className: 'llm-prov-left' },
          h('span', { className: 'llm-prov-spine' }),
          h('strong', null, PROVIDER_LABELS[prov] || prov),
        ),
        h('div', { className: 'llm-prov-right' },
          isProvActive ? icon('done', { size: 16 }) : null,
          h('span', { className: 'mx-tag mx-tabular' }, String(provModels.length)),
          icon('chevron-right', { size: 16 }),
        ),
      );
      bodyList.append(row);
    }
  };

  flyout.addEventListener('mouseenter', cancelClose);
  flyout.addEventListener('mouseleave', scheduleClose);
  pop.addEventListener('mouseleave', scheduleClose);

  return {
    setModels: (next) => { models = Array.isArray(next) ? next : []; paint(); },
    paint,
    reset: () => { query = ''; search.value = ''; pinnedProvider = null; hideFlyout(); paint(); },
    focusSearch: () => search.focus(),
  };
}
