/** @fileoverview Reusable Matrix v3 pure-DOM UI primitive factories (`mx-*`). */
import { h } from './dom.js';
import { icon } from './icon.js';
import { providerToken } from './provider.js';
import { getStateMeta } from './state-registry.js';
import { openMxPopover } from './mx-overlays.js';

/** Creates a button (`primary` | `secondary` | `ghost` | `danger`). */
export function mxButton({ label, variant = 'secondary', size = 'md', iconName = null, title = '', disabled = false, onClick } = {}) {
  const cls = [
    'mx-btn',
    variant === 'primary' ? 'mx-btn--primary' : variant === 'ghost' ? 'mx-btn--ghost' : variant === 'danger' ? 'mx-btn--danger' : '',
    size === 'sm' ? 'mx-btn--sm' : '',
  ].filter(Boolean).join(' ');
  return h('button', {
    className: cls,
    type: 'button',
    title: title || undefined,
    disabled: Boolean(disabled),
    textContent: !iconName && label ? label : undefined,
    onClick,
  }, iconName ? icon(iconName, { size: 16 }) : null, iconName && label ? label : null);
}

/** Creates a 2-to-4-option segmented control. */
export function mxSegmented({ items = [], value, ariaLabel = 'Options', onChange } = {}) {
  let active = value ?? items[0]?.[0];
  const root = h('div', { className: 'mx-seg', role: 'group', 'aria-label': ariaLabel });
  const btns = items.map(([val, label]) => {
    const btn = h('button', {
      className: 'mx-seg-btn',
      type: 'button',
      'aria-pressed': String(val === active),
      onClick: () => {
        active = val;
        for (const [b, bVal] of btns) b.setAttribute('aria-pressed', String(bVal === active));
        onChange?.(val);
      },
    }, label);
    return [btn, val];
  });
  root.append(...btns.map(([b]) => b));
  return root;
}

/** Creates an underline tab bar (`items`: `[id, label, count?]`). */
export function mxTabs({ items = [], value, onChange } = {}) {
  let active = value ?? items[0]?.[0];
  const root = h('div', { className: 'mx-tabs', role: 'tablist' });
  const tabs = items.map(([id, label, count]) => {
    const tab = h('button', {
      className: 'mx-tab',
      type: 'button',
      role: 'tab',
      'aria-selected': String(id === active),
      textContent: label,
      onClick: () => {
        active = id;
        for (const [t, tid] of tabs) t.setAttribute('aria-selected', String(tid === active));
        onChange?.(id);
      },
    }, count != null ? h('span', { className: 'mx-tab-count' }, String(count)) : null);
    return [tab, id];
  });
  root.append(...tabs.map(([t]) => t));
  return root;
}

/** Creates an accessible switch control for immediate settings. */
export function mxSwitch({ checked = false, label = '', onChange } = {}) {
  let on = Boolean(checked);
  const sw = h('button', {
    className: 'mx-switch',
    type: 'button',
    role: 'switch',
    'aria-checked': String(on),
    'aria-label': label || 'Toggle',
    onClick: () => {
      on = !on;
      sw.setAttribute('aria-checked', String(on));
      onChange?.(on);
    },
  });
  if (!label) return sw;
  return h('label', { className: 'mx-switch-row' }, h('span', null, label), sw);
}

/** Creates a provider chip with 3px spine, monogram glyph, and optional gateway note. */
export function mxProviderChip(input, { compact = false, showGateway = true, modelLabel = '' } = {}) {
  const p = providerToken(input);
  const text = modelLabel || p.label;
  return h('span', {
    className: 'mx-provider-chip',
    vars: p.cssVar ? { 'mx-spine': `var(${p.cssVar})` } : null,
    title: p.viaGateway ? `${text} (via OpenRouter)` : text,
  },
    icon(p.glyph, { size: 16 }),
    compact ? null : h('span', null, text),
    !compact && showGateway && p.viaGateway ? h('span', { className: 'mx-gateway-tag' }, 'via OpenRouter') : null,
  );
}

/** Creates a unified state indicator (icon + text, never a filled pill). */
export function mxStatus(rawStatus, { text = '' } = {}) {
  const st = getStateMeta(rawStatus);
  return h('span', {
    className: 'mx-status',
    dataset: { state: st.key, tone: st.tone },
  }, icon(st.icon, { size: 16 }), h('span', null, text || st.label));
}

/** Creates a sandbox posture badge (`kernel` | `container` | `unsandboxed`). */
export function mxSandboxBadge(mode = 'kernel') {
  const m = String(mode).toLowerCase();
  const cfg = m.includes('container')
    ? { ic: 'sandbox-container', label: 'Container sandbox', tone: 'neutral' }
    : m.includes('off') || m.includes('unsandboxed')
      ? { ic: 'sandbox-off', label: 'Unsandboxed (approved once)', tone: 'warn' }
      : { ic: 'sandbox-kernel', label: 'Kernel sandbox', tone: 'neutral' };
  return h('span', { className: 'mx-sandbox-badge', dataset: { tone: cfg.tone } }, icon(cfg.ic, { size: 16 }), cfg.label);
}

/** Creates a 6px horizontal survival bar (solid provider fill + hatched waste). */
export function mxSurvivalBar({ pct = 100, providerInput = 'anthropic', label = '' } = {}) {
  const p = providerToken(providerInput);
  const clamped = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
  return h('div', { className: 'mx-survival' },
    h('div', { className: 'mx-survival-track', vars: p.cssVar ? { 'mx-spine': `var(${p.cssVar})` } : null },
      h('div', { className: 'mx-survival-fill', vars: { 'mx-pct': `${clamped}%` } }),
    ),
    h('span', { className: 'mx-survival-num' }, label || `${clamped}%`),
  );
}

/** Creates a left-aligned empty state with heading, explanation, and actions. */
export function mxEmptyState({ title, description, actions = [] } = {}) {
  return h('div', { className: 'mx-empty' },
    h('h3', { className: 'mx-sec-title' }, title || 'Nothing here yet'),
    description ? h('p', { className: 'mx-small' }, description) : null,
    actions.length ? h('div', { className: 'mx-empty-actions' }, actions) : null,
  );
}

/** Creates a row/toolbar `⋯` overflow menu trigger opening an anchored `.mx-menu`. */
export function mxOverflowMenu({ items = [], triggerLabel = 'More actions', subtle = false } = {}) {
  const btn = h('button', {
    className: `mx-icon-btn${subtle ? ' mx-row-overflow' : ''}`,
    type: 'button',
    title: triggerLabel,
    'aria-label': triggerLabel,
  }, icon('overflow', { size: 16 }));

  btn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const menu = h('div', { className: 'mx-menu', role: 'menu' });
    const close = openMxPopover(btn, menu, { align: 'end' });
    for (const it of items) {
      if (!it) continue;
      menu.append(h('button', {
        className: 'mx-menu-item',
        type: 'button',
        role: 'menuitem',
        dataset: it.danger ? { danger: 'true' } : null,
        onClick: () => { close(); it.onSelect?.(); },
      }, it.icon ? icon(it.icon, { size: 16 }) : null, it.label));
    }
  });
  return btn;
}
