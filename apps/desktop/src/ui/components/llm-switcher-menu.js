/** @fileoverview Provider-grouped submenu & flyout renderer for the Multi-LLM Switcher. */
import { h } from './dom.js';
import { icon } from './icon.js';
import { providerToken } from './provider.js';
import { mxButton, mxProviderChip, mxSegmented } from './mx-primitives.js';
import { applyThinkingOptions, getSupportedThinkingLevels } from './thinking-levels.helper.js';

export const PROVIDER_ORDER = ['anthropic', 'openai', 'gemini', 'openrouter', 'groq', 'deepseek', 'xai', 'mistral', 'together', 'cerebras', 'ollama', 'lm-studio', 'llama-cpp', 'vllm'];
export const PROVIDER_LABELS = {
  anthropic: 'Anthropic', openai: 'OpenAI', gemini: 'Gemini', openrouter: 'OpenRouter',
  groq: 'Groq', deepseek: 'DeepSeek', xai: 'xAI', mistral: 'Mistral', together: 'Together', cerebras: 'Cerebras',
  ollama: 'Ollama', 'lm-studio': 'LM Studio', 'llama-cpp': 'llama.cpp', vllm: 'vLLM',
};
const ROLE_TARGETS = [['active', 'Executor (Chat)'], ['orchestrator', 'Planner'], ['subAgent', 'Sub-Agent']];
const ROLE_DESCRIPTIONS = {
  active: 'Executor (chat + default sub-agents)',
  orchestrator: 'Planner (runs before Executor when Orchestrate is on)',
  subAgent: 'Sub-Agent override (optional; defaults to Executor)',
};
const THINKING_LEVELS = [['auto', 'Auto'], ['off', 'Off'], ['low', 'Low'], ['medium', 'Med'], ['high', 'High'], ['xhigh', 'XHigh'], ['max', 'Max']];

function getClipBounds(el, margin = 12) {
  const bounds = { top: margin, bottom: window.innerHeight - margin, left: margin, right: window.innerWidth - margin };
  const clipSet = new Set(['hidden', 'clip', 'auto', 'scroll']);
  let cur = el?.parentElement;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    if (typeof getComputedStyle === 'function') {
      const st = getComputedStyle(cur);
      const ovY = st.overflowY || st.overflow;
      const ovX = st.overflowX || st.overflow;
      const r = cur.getBoundingClientRect();
      if (clipSet.has(ovY)) {
        bounds.top = Math.max(bounds.top, r.top + margin);
        bounds.bottom = Math.min(bounds.bottom, r.bottom - margin);
      }
      if (clipSet.has(ovX)) {
        bounds.left = Math.max(bounds.left, r.left + margin);
        bounds.right = Math.min(bounds.right, r.right - margin);
      }
    }
    cur = cur.parentElement;
  }
  return bounds;
}

export function groupModelsByKey(provModels) {
  const byKey = new Map();
  for (const m of provModels) {
    const keyId = m.apiKeyId || '';
    if (!byKey.has(keyId)) {
      byKey.set(keyId, {
        keyId,
        keyLabel: m.keyLabel || '',
        keyHint: m.keyHint || '',
        isFreeTier: Boolean(m.isFreeTier),
        models: [],
      });
    }
    byKey.get(keyId).models.push(m);
  }
  return Array.from(byKey.values()).sort((a, b) => {
    if (!a.keyId && b.keyId) return 1;
    if (a.keyId && !b.keyId) return -1;
    return (a.keyLabel || a.keyId).toLowerCase().localeCompare((b.keyLabel || b.keyId).toLowerCase());
  });
}

function targetModelFor(roleTarget, state) {
  const orch = state?.orchestration || state?.settings?.orchestration;
  if (roleTarget === 'orchestrator') return orch?.orchestrator || state?.defaultRoles?.planner || { provider: state?.activeProvider || 'gemini', modelId: state?.activeModelId || '', apiKeyId: state?.activeApiKeyId || '' };
  if (roleTarget === 'subAgent') return orch?.subAgent || state?.defaultRoles?.coder || { provider: state?.activeProvider || 'gemini', modelId: state?.activeModelId || '', apiKeyId: state?.activeApiKeyId || '' };
  return { provider: state?.activeProvider || 'gemini', modelId: state?.activeModelId || '', apiKeyId: state?.activeApiKeyId || '' };
}

function buildModelItem(m, curTarget, showProviderBadge, onSelect, showKeyBadge = false) {
  const isAct = m.modelId === curTarget.modelId && m.provider === curTarget.provider
    && (!curTarget.apiKeyId || !m.apiKeyId || m.apiKeyId === curTarget.apiKeyId);
  const ctxLbl = m.contextWindow ? ` · ${Math.round(Number(m.contextWindow) / 1000)}k` : '';
  const keyBadgeText = m.keyLabel ? `${m.keyLabel}${m.isFreeTier ? ' · Free' : ''}` : '';
  return h('button', {
    className: `llm-flyout-item${isAct ? ' is-active' : ''}`,
    type: 'button',
    onClick: (ev) => { ev.stopPropagation(); onSelect(m); },
  },
    h('div', { className: 'llm-flyout-main' },
      h('div', { className: 'mx-tool-meta' },
        h('strong', null, m.displayName || m.modelId),
        showProviderBadge ? mxProviderChip(m.provider, { showGateway: false, compact: true }) : null,
        showKeyBadge && keyBadgeText ? h('span', { className: 'mx-tag', dataset: { tone: m.isFreeTier ? 'warn' : 'ok' }, title: m.keyHint ? `API Key ${m.keyHint}` : keyBadgeText }, keyBadgeText) : null,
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
  const collapsedKeys = new Set();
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

    const groups = groupModelsByKey(provModels);
    const hasKeyGroups = groups.some((g) => Boolean(g.keyId));
    const onPick = (sel) => {
      pinnedProvider = null;
      hideFlyout();
      onSelectModel(sel, roleTarget);
    };

    const content = hasKeyGroups
      ? groups.map((g) => {
          const groupKey = `${prov}::${g.keyId}`;
          const isCollapsed = collapsedKeys.has(groupKey);
          const groupEl = h('div', { className: `llm-key-group${isCollapsed ? ' is-collapsed' : ''}`, dataset: { apiKeyId: g.keyId } });
          const headBtn = h('button', {
            className: 'llm-key-group-head',
            type: 'button',
            'aria-expanded': String(!isCollapsed),
            onClick: (ev) => {
              ev.stopPropagation();
              const nextCollapsed = !collapsedKeys.has(groupKey);
              if (nextCollapsed) collapsedKeys.add(groupKey);
              else collapsedKeys.delete(groupKey);
              groupEl.classList.toggle('is-collapsed', nextCollapsed);
              headBtn.setAttribute('aria-expanded', String(!nextCollapsed));
            },
          },
            h('div', { className: 'llm-key-group-title' },
              h('span', { className: 'llm-key-group-chevron' }, icon('chevron-down', { size: 16 })),
              h('span', null, g.keyLabel || g.keyId || 'Built-in / Local'),
              g.keyHint ? h('span', { className: 'llm-key-group-hint mx-mono' }, g.keyHint) : null,
            ),
            h('div', { className: 'llm-key-group-meta' },
              g.keyId ? h('span', { className: 'mx-tag', dataset: { tone: g.isFreeTier ? 'warn' : 'ok' } }, g.isFreeTier ? 'Free' : 'Paid') : null,
              h('span', { className: 'mx-meta-line mx-tabular' }, String(g.models.length)),
            ),
          );
          const itemsEl = h('div', { className: 'llm-key-group-items' },
            ...g.models.map((m) => buildModelItem(m, curTarget, false, onPick, false)),
          );
          groupEl.append(headBtn, itemsEl);
          return groupEl;
        })
      : provModels.map((m) => buildModelItem(m, curTarget, false, onPick, false));

    flyout.replaceChildren(
      h('div', { className: 'llm-flyout-head' },
        h('span', null, `${PROVIDER_LABELS[prov] || prov} Models`),
        h('span', { className: 'mx-meta-line' }, `${provModels.length} enabled`),
      ),
      ...content,
    );
    flyout.classList.remove('is-hidden', 'flip-left');
    const popRect = pop.getBoundingClientRect();
    const rowRect = rowEl.getBoundingClientRect();
    const bounds = getClipBounds(pop, 12);
    const maxH = Math.max(120, Math.min(340, bounds.bottom - bounds.top));
    flyout.style.top = '0px';
    flyout.style.maxHeight = `${maxH}px`;
    const flyHeight = Math.min(flyout.offsetHeight || 260, maxH);
    // Clamp against clipping ancestors (e.g. .harness-shell) and viewport so the flyout never clips.
    const viewportTop = Math.max(bounds.top, Math.min(rowRect.top - 4, bounds.bottom - flyHeight));
    flyout.style.top = `${viewportTop - popRect.top - (pop.clientTop || 0)}px`;
    if (popRect.right + (flyout.offsetWidth || 340) > bounds.right) flyout.classList.add('flip-left');
  };

  const paint = () => {
    const s = ctx?.state?.settings || {};
    fbBadge.textContent = `Auto-Fallback: ${(s.autoFallbackEnabled ?? true) ? 'ON' : 'OFF'} · ESC`;
    const curTarget = targetModelFor(roleTarget, ctx?.state);
    const desc = ROLE_DESCRIPTIONS[roleTarget] || 'Executor';
    const curKeyMatch = curTarget.apiKeyId
      ? models.find((m) => m.provider === curTarget.provider && m.apiKeyId === curTarget.apiKeyId)
      : null;
    const curKeyLabel = curKeyMatch?.keyLabel || (roleTarget === 'active' ? ctx?.state?.activeKeyLabel : '') || '';
    roleHint.textContent = `${desc}: ${curTarget.provider || '—'}${curKeyLabel ? ` (${curKeyLabel})` : ''} / ${curTarget.modelId || 'same as executor'}`;
    const isRole = roleTarget === 'orchestrator' || roleTarget === 'subAgent';
    roleThinkWrap.hidden = !isRole;
    if (isRole) {
      const mInfo = models.find((m) => m.provider === curTarget.provider && m.modelId === curTarget.modelId);
      const supports = mInfo ? mInfo.supportsThinking !== false : true;
      applyThinkingOptions(roleThinkSel, getSupportedThinkingLevels(curTarget.provider, curTarget.modelId, supports), curTarget.thinkingLevel || 'auto', !supports);
    }
    for (const [id, b] of roleBtns) b.classList?.toggle?.('is-active', id === roleTarget);

    const q = query.trim().toLowerCase();
    bodyList.replaceChildren();
    if (q) {
      hideFlyout();
      const hits = models.filter((m) => `${m.provider} ${m.modelId} ${m.displayName} ${m.keyLabel || ''} ${m.keyHint || ''}`.toLowerCase().includes(q));
      if (!hits.length) { bodyList.append(h('div', { className: 'mx-small' }, 'No matching enabled models.')); return; }
      for (const m of hits) bodyList.append(buildModelItem(m, curTarget, true, (sel) => onSelectModel(sel, roleTarget), Boolean(m.keyLabel)));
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
