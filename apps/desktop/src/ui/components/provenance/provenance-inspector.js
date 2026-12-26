/** @fileoverview Provenance Inspector sidebar, AST span summary cards, file selector, and shared token helpers. */
import { h } from '../core/dom.js';
import { providerToken } from '../core/provider.js';
import { mxButton, mxEmptyState, mxProviderChip, mxStatus } from '../core/mx-primitives.js';

export function spineVar(provider, authorType) {
  if (authorType === 'HUMAN') return 'var(--mx-ink-3)';
  const p = providerToken(provider || '');
  return p.cssVar ? `var(${p.cssVar})` : 'var(--mx-ink-3)';
}

export const compactModel = (m, p, a) => (m ? String(m).split('/').pop() : a === 'HUMAN' ? 'human' : p || 'llm');
export const shortCost = (n) => {
  const v = Number(n || 0);
  return v === 0 ? '$0.00' : v < 0.001 ? `$${v.toFixed(4)}` : v < 1 ? `$${v.toFixed(3)}` : `$${v.toFixed(2)}`;
};
export const swapText = (p) => (
  (p?.wasSwapped || (p?.requestedModelId && p.requestedModelId !== p.modelId) || p?.upstreamProvider)
    ? `${p.requestedModelId || p.modelId || '?'} -> ${p.modelId || '?'}${p.upstreamProvider ? ` via ${p.upstreamProvider}` : ''}`
    : null
);
export const spanStatus = (p, d) => p?.status || d?.status || (p?.vcsRevisionId ? 'COMMITTED' : p?.spanId ? 'TRACKED' : 'UNTRACKED');

/** Populates the blame file selector grouped by tracked provenance files and workspace source files. */
export function populateFileSelect(select, blame, wsFiles) {
  const tracked = blame?.availableFiles?.length ? [...blame.availableFiles] : (blame?.filePath ? [blame.filePath] : []);
  const set = new Set(tracked);
  const wsOnly = (wsFiles || []).filter((f) => !set.has(f));
  if (blame?.filePath && !set.has(blame.filePath) && !wsOnly.includes(blame.filePath)) tracked.unshift(blame.filePath);
  const mkGroup = (label, files) => h('optgroup', { label }, files.map((f) => h('option', { value: f, selected: f === blame?.filePath }, f)));
  select.replaceChildren(...[tracked.length ? mkGroup('Tracked Provenance Files', tracked) : null, wsOnly.length ? mkGroup('Workspace Source Files', wsOnly) : null].filter(Boolean));
  if (blame?.filePath) select.value = blame.filePath;
}

/** Renders the Provenance Inspector sidebar for the currently selected line or AST span. */
export function renderInspector(host, popover, dec, ctx) {
  const realSt = popover?.status || dec?.status;
  const head = h('div', { className: 'mx-tool-head' },
    h('h3', { className: 'mx-sec-title' }, 'Provenance Inspector'),
    dec?.spanId ? mxStatus(realSt === 'COMMITTED' ? 'done' : realSt === 'DIRTY' ? 'needs-you' : 'active', { text: realSt || 'TRACKED' }) : mxStatus('idle', { text: 'IDLE' }),
  );

  if (!popover && !dec) {
    host.replaceChildren(h('aside', { className: 'mx-prov-inspector' },
      head,
      h('p', { className: 'mx-small' }, 'Click any tracked line or AST span card to inspect attribution, cost, AST symbol, ADRs, and DAG origin.'),
    ));
    return;
  }

  const p = popover || dec;
  const swap = swapText(p);
  const adrs = p.linkedAdrs?.map((a) => a.title || a.id) || p.adrTitles || p.memoryNodeIds || [];
  const rows = [
    ['Range', `${p.filePath || ''} L${p.startLine}–L${p.endLine}`],
    ['Provider', p.provider || (p.authorType === 'HUMAN' ? 'human' : 'unknown')],
    ['Model', p.modelId || 'unattributed'],
    ['Cost', `$${Number(p.costUsd || 0).toFixed(4)}`],
    ['AST Symbol', p.astSymbolPath || 'module-scope'],
    ['Status', spanStatus(p, dec)],
    ['Linked ADRs', adrs.length ? adrs.join(', ') : 'None'],
  ];
  const nodeId = p.dagJumpTarget?.nodeId || p.conversationNodeId;

  host.replaceChildren(h('aside', {
    className: 'mx-prov-inspector',
    vars: { 'mx-spine': spineVar(p.provider, p.authorType) },
  },
    head,
    swap ? h('span', { className: 'mx-tag', dataset: { tone: 'warn' } }, `Upstream Swap: ${swap}`) : null,
    rows.map(([k, v]) => h('div', { className: 'mx-prov-kv' },
      h('span', { className: 'mx-small' }, k),
      h('span', { className: 'mx-mono' }, v ?? '—'),
    )),
    nodeId ? mxButton({ label: 'Jump to Node in DAG', variant: 'primary', size: 'sm', onClick: () => ctx?.jumpToDagNode?.(nodeId) }) : null,
  ));
}

/** Renders the AST Span Summary card stack for the active file. */
export function renderSpanSummary(host, blame, activeSpanId, onSelectSpan, onJumpToLine) {
  const seen = new Set(), items = [];
  for (const dec of blame.decorations || []) {
    if (dec.spanId && !seen.has(dec.spanId)) { seen.add(dec.spanId); items.push({ dec, pop: blame.popovers?.[dec.spanId] || null }); }
  }
  if (!items.length) {
    host.replaceChildren(mxEmptyState({
      title: 'No AST provenance spans',
      description: 'No tracked AST provenance spans recorded for this file yet. Switch to Line blame to inspect raw workspace source.',
    }));
    return;
  }

  host.replaceChildren(h('div', { className: 'mx-tools-pane' }, items.map(({ dec, pop }) => {
    const active = dec.spanId === activeSpanId;
    const start = pop?.startLine ?? dec.startLine, end = pop?.endLine ?? dec.endLine;
    const st = spanStatus(pop, dec), swap = swapText(pop);
    return h('div', {
      className: 'mx-span-card',
      dataset: { active: String(active) },
      vars: { 'mx-spine': spineVar(dec.provider, dec.authorType) },
      onClick: () => onSelectSpan(dec.spanId, dec),
    },
      h('div', { className: 'mx-tool-head' },
        h('div', { className: 'mx-tool-meta' },
          h('strong', { className: 'mx-mono' }, pop?.astSymbolPath || 'module-scope'),
          h('span', { className: 'mx-tag' }, `L${start}–L${end}`),
        ),
        h('div', { className: 'mx-tool-actions' },
          mxStatus(st === 'COMMITTED' ? 'done' : st === 'DIRTY' ? 'needs-you' : 'active', { text: st }),
          mxButton({ label: 'Jump to line', variant: 'primary', size: 'sm', onClick: (e) => { e.stopPropagation(); onJumpToLine(dec.spanId, dec, start); } }),
        ),
      ),
      h('div', { className: 'mx-tool-meta' },
        mxProviderChip(dec.provider || 'llm', { modelLabel: compactModel(pop?.modelId || dec.modelId, dec.provider, dec.authorType) }),
        h('span', { className: 'mx-tag mx-tabular' }, `$${Number(pop?.costUsd || 0).toFixed(4)}`),
        swap ? h('span', { className: 'mx-tag', dataset: { tone: 'warn' } }, `Swap: ${swap}`) : null,
      ),
    );
  })));
}
