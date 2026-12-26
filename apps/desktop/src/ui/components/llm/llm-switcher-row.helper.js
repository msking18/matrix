/** @fileoverview Grouped API-key model flyout renderer extracted from llm-switcher-menu.js. */
import { h } from '../core/dom.js';
import { icon } from '../core/icon.js';

/** Renders collapsible per-API-key model groups for the provider flyout. */
export function buildKeyGroupElements({ prov, groups, collapsedKeys, curTarget, isRole, onPick, buildModelItem }) {
  return groups.map((g) => {
    const groupKey = `${prov}::${g.keyId}`;
    const hasActive = curTarget?.provider === prov && g.models.some((m) => m.modelId === curTarget.modelId && (!curTarget.apiKeyId || !m.apiKeyId || m.apiKeyId === curTarget.apiKeyId));
    if (hasActive) collapsedKeys.delete(groupKey);
    const isCollapsed = !hasActive && collapsedKeys.has(groupKey);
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
      ...g.models.map((m) => buildModelItem(m, curTarget, false, onPick, false, isRole)),
    );
    groupEl.append(headBtn, itemsEl);
    return groupEl;
  });
}
