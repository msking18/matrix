/** @fileoverview Dev-only Matrix v3 styleguide verifying fonts, tokens, brand mark, and all custom icons. */
import { icon } from './components/core/icon.js';
import { h } from './components/core/dom.js';
import {
  mxButton, mxEmptyState, mxOverflowMenu, mxProviderChip, mxSandboxBadge,
  mxSegmented, mxStatus, mxSurvivalBar, mxSwitch, mxTabs,
} from './components/core/mx-primitives.js';
import { openMxConfirmDialog, openMxDrawer, showMxToast } from './components/core/mx-overlays.js';
import { createDecisionCard } from './components/core/mx-decision-card.js';

const THEMES = [
  ['graphite', 'Graphite'], ['ink', 'Ink'], ['contrast', 'Contrast'], ['dusk', 'Dusk'], ['mochi', 'Sakura Mochi'],
];
const DENSITIES = [['compact', 'Compact'], ['cozy', 'Cozy'], ['comfortable', 'Comfortable']];
const SIZES = [[16, '16px'], [20, '20px'], [24, '24px']];

const TOKENS = [
  'canvas', 'panel', 'raised', 'overlay', 'line', 'line-control', 'ink-1', 'ink-2', 'ink-3',
  'prov-anthropic', 'prov-gemini', 'prov-openai', 'prov-open', 'prov-local',
  'ok', 'warn', 'danger', 'grp-1', 'grp-2', 'grp-3', 'grp-4', 'grp-5', 'grp-6',
];

const ICON_GROUPS = [
  ['Brand & Navigation', [
    'brand', 'home', 'graph', 'swarm', 'automation', 'provenance', 'usage', 'tools', 'keys',
    'settings', 'project-settings', 'chat', 'panel-toggle', 'inspector-toggle', 'dock-toggle', 'command',
  ]],
  ['Node & Task States', [
    'queued', 'running', 'needs-you', 'gated', 'done', 'dead-end', 'failed', 'archived',
    'skipped', 'blocked', 'waiting', 'conflict',
  ]],
  ['Actions & Window Controls', [
    'send', 'stop', 'queue', 'steer', 'attach', 'mention', 'slash', 'thinking', 'gate', 'split',
    'worktree', 'browser', 'fork', 'hot-swap', 'rollback', 'add', 'close', 'search', 'overflow',
    'chevron-down', 'chevron-up', 'chevron-left', 'chevron-right', 'filter', 'sort', 'layout',
    'link', 'group', 'copy', 'edit', 'delete', 'archive-action', 'pin', 'open-external', 'refresh',
    'export', 'import', 'play', 'pause', 'unload', 'drag-handle', 'zoom-in', 'zoom-out', 'fit',
    'win-min', 'win-max', 'win-restore', 'win-close',
  ]],
  ['Objects', [
    'file', 'folder', 'diff', 'branch', 'merge', 'terminal', 'database', 'memory', 'adr', 'skill',
    'rule', 'plugin', 'mcp-server', 'webhook', 'api-token', 'cron', 'cost', 'token', 'cache',
    'clock', 'cpu', 'ram', 'gpu', 'local-model', 'cloud-model',
  ]],
  ['Security & People / Providers', [
    'shield', 'lock', 'key-sealed', 'sandbox-kernel', 'sandbox-container', 'sandbox-off',
    'trust-workspace', 'allowlist', 'redaction', 'loopback',
    'human', 'anthropic', 'gemini', 'openai', 'openrouter', 'groq', 'deepseek', 'xai',
    'mistral', 'together', 'cerebras', 'local',
  ]],
];

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
};

let activeSize = 20;

function mountSeg(host, items, activeVal, onPick) {
  for (const [val, label] of items) {
    const btn = el('button', null, label);
    btn.type = 'button';
    btn.setAttribute('aria-pressed', String(val === activeVal));
    btn.addEventListener('click', () => {
      for (const b of host.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b === btn));
      onPick(val);
    });
    host.append(btn);
  }
}

function renderBody() {
  const root = document.getElementById('sg-root');
  if (!root) return;
  root.replaceChildren();

  const brandSec = el('section', 'sg-sec');
  brandSec.append(el('h2', 'sg-h2', 'Brand mark (V1 Weighted One Ring)'));
  const brandRow = el('div', 'sg-brand-row');
  const img = el('img', 'sg-mark');
  img.src = '/assets/matrix-mark.svg';
  img.alt = 'Matrix mark';
  brandRow.append(img, icon('brand', { size: 24 }), icon('brand', { size: 20 }), icon('brand', { size: 16 }));
  brandSec.append(brandRow);
  root.append(brandSec);

  const tokSec = el('section', 'sg-sec');
  tokSec.append(el('h2', 'sg-h2', 'Theme tokens & group borders'));
  const swGrid = el('div', 'sg-swatches');
  for (const name of TOKENS) {
    const sw = el('div', 'sg-sw');
    sw.dataset.tok = `--mx-${name}`;
    sw.append(el('i', 'sg-sw-chip'), el('span', null, name));
    swGrid.append(sw);
  }
  tokSec.append(swGrid);
  root.append(tokSec);

  const typeSec = el('section', 'sg-sec');
  typeSec.append(el('h2', 'sg-h2', 'Typography (Hanken Grotesk & Commit Mono)'));
  const typeBox = el('div', 'sg-type-box');
  typeBox.append(
    el('div', 'sg-t-metric', '$1.4280 · 91.4%'),
    el('div', 'sg-t-page', 'Page title (20px)'),
    el('div', 'sg-t-title', 'Section title (14px)'),
    el('div', null, 'Body text (13px) in Hanken Grotesk for long-session readability.'),
    el('div', 'sg-t-small', 'Secondary text & table headers (12px)'),
    el('div', 'sg-t-caption', 'Graph caption (11px)'),
    el('div', 'sg-t-mono', 'Commit Mono: D:\\Media\\Projects\\Gemini\\Matrix · claude-sonnet-4-5'),
  );
  typeSec.append(typeBox);
  root.append(typeSec);

  const primSec = el('section', 'sg-sec');
  primSec.append(el('h2', 'sg-h2', 'Primitives & Cross-Cutting Patterns'));
  const primGrid = h('div', { className: 'sg-prim-grid' },
    h('div', { className: 'mx-card' },
      h('h3', { className: 'mx-sec-title' }, 'Buttons, Segmented & Tabs'),
      h('div', { className: 'sg-row' },
        mxButton({ label: 'Send turn', variant: 'primary', iconName: 'send' }),
        mxButton({ label: 'Open workspace', variant: 'secondary' }),
        mxButton({ label: 'Cancel', variant: 'ghost' }),
        mxButton({ label: 'Revoke key', variant: 'danger', iconName: 'delete' }),
      ),
      mxSegmented({ items: [['active', 'Active'], ['archived', 'Archived']], value: 'active', ariaLabel: 'Filter' }),
      mxTabs({ items: [['files', 'Files', 4], ['tasks', 'Tasks', 7], ['swarm', 'Swarm']], value: 'files' }),
    ),
    h('div', { className: 'mx-card' },
      h('h3', { className: 'mx-sec-title' }, 'Providers, States & Sandbox'),
      h('div', { className: 'sg-row' },
        mxProviderChip({ provider: 'openrouter', modelId: 'anthropic/claude-sonnet-4-5', upstreamProvider: 'anthropic' }, { modelLabel: 'claude-sonnet-4.5' }),
        mxProviderChip({ provider: 'gemini', modelId: 'gemini-2.5-pro' }, { modelLabel: 'gemini-2.5-pro' }),
        mxProviderChip({ provider: 'ollama', modelId: 'qwen2.5-coder:14b' }, { modelLabel: 'qwen2.5-coder' }),
      ),
      h('div', { className: 'sg-row' },
        mxStatus('RUNNING'), mxStatus('NEEDS_YOU'), mxStatus('GATED'), mxStatus('DONE'), mxStatus('FAILED'),
      ),
      h('div', { className: 'sg-row' }, mxSandboxBadge('kernel'), mxSandboxBadge('container'), mxSandboxBadge('unsandboxed')),
      mxSurvivalBar({ pct: 86, providerInput: 'anthropic', label: '86% ($0.0480)' }),
      mxSurvivalBar({ pct: 42, providerInput: 'openai', label: '42% ($0.0230)' }),
    ),
    h('div', { className: 'mx-card' },
      h('h3', { className: 'mx-sec-title' }, 'Forms & Overlays'),
      h('div', { className: 'mx-field' },
        h('label', { className: 'mx-label' }, 'Key label'),
        h('input', { className: 'mx-input', type: 'text', placeholder: 'Anthropic production' }),
      ),
      mxSwitch({ checked: true, label: 'Auto-fallback on rate limit' }),
      h('div', { className: 'sg-row' },
        mxButton({ label: 'Open drawer', onClick: () => openMxDrawer({ title: 'Add API key', subtitle: 'Write-only enclave', renderBody: (b) => b.append(h('p', { className: 'mx-small' }, 'Drawer body content')) }) }),
        mxButton({ label: 'Confirm delete', variant: 'danger', onClick: () => openMxConfirmDialog({ title: 'Revoke key?', message: 'Agents using this key will stop.', confirmLabel: 'Revoke key', destructive: true }) }),
        mxButton({ label: 'Show toast', onClick: () => showMxToast('Settings saved', { kind: 'info' }) }),
      ),
    ),
    createDecisionCard({
      title: 'Claude hit its rate limit on Enclave hot-swap',
      detail: 'Resume on Gemini 2.5 Pro? Carries 4 plan steps and 3 file invariants.',
      consequence: 'Dead ends skipped automatically.',
      actions: [
        { label: 'Hot-swap to Gemini', primary: true },
        { label: 'Wait for cooldown' },
      ],
    }).element,
  );
  const demoTable = h('div', { className: 'mx-table-wrap' },
    h('table', { className: 'mx-table' },
      h('thead', null, h('tr', null, h('th', null, 'Model'), h('th', { className: 'mx-num' }, 'Spend'), h('th', null, 'Survived'), h('th', null, ''))),
      h('tbody', null,
        h('tr', null,
          h('td', null, mxProviderChip({ provider: 'anthropic', modelId: 'claude-sonnet-4-5' }, { modelLabel: 'claude-sonnet-4.5' })),
          h('td', { className: 'mx-num' }, '$0.0480'),
          h('td', null, mxSurvivalBar({ pct: 91, providerInput: 'anthropic' })),
          h('td', null, h('div', { className: 'mx-row-actions' }, mxOverflowMenu({ subtle: true, items: [{ label: 'Edit caps', icon: 'edit' }, { label: 'Revoke', icon: 'delete', danger: true }] }))),
        ),
      ),
    ),
  );
  primSec.append(primGrid, demoTable, mxEmptyState({
    title: 'No MCP servers yet',
    description: 'Add one so agents can reach your tools.',
    actions: [mxButton({ label: 'Add server', variant: 'primary' }), mxButton({ label: 'Import from another app' })],
  }));
  root.append(primSec);

  for (const [groupTitle, names] of ICON_GROUPS) {
    const sec = el('section', 'sg-sec');
    sec.append(el('h2', 'sg-h2', `${groupTitle} (${names.length})`));
    const grid = el('div', 'sg-icons-grid');
    for (const name of names) {
      const cell = el('div', 'sg-icon-cell');
      cell.append(icon(name, { size: activeSize }), el('span', 'sg-icon-name', name));
      grid.append(cell);
    }
    sec.append(grid);
    root.append(sec);
  }
}

mountSeg(document.getElementById('sg-themes'), THEMES, 'graphite', (v) => { document.documentElement.dataset.theme = v; });
mountSeg(document.getElementById('sg-densities'), DENSITIES, 'cozy', (v) => { document.documentElement.dataset.density = v; });
mountSeg(document.getElementById('sg-sizes'), SIZES, activeSize, (v) => { activeSize = v; renderBody(); });
renderBody();
