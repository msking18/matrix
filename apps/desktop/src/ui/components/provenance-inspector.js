/** @fileoverview Provenance Inspector sidebar, AST span summary cards, file selector, and shared styling helpers. */

const SVG_NS = 'http://www.w3.org/2000/svg';
const COLORS = { gemini: '#38BDF8', anthropic: '#FB923C', openai: '#34D399', openrouter: '#C084FC', groq: '#F97316', deepseek: '#3B82F6', xai: '#E2E8F0', mistral: '#F59E0B', together: '#2DD4BF', cerebras: '#F472B6', ollama: '#FACC15', 'lm-studio': '#FACC15', 'llama-cpp': '#FACC15', vllm: '#FACC15', human: '#94A3B8', emerald: '#38BDF8', violet: '#FB923C', cyan: '#34D399', indigo: '#C084FC', amber: '#FACC15', slate: '#94A3B8' };
const LOCAL_PROVS = new Set(['ollama', 'lm-studio', 'llama-cpp', 'vllm']);

export const badgeCls = (p) => (p ? `badge-${LOCAL_PROVS.has(p) ? 'local' : p}` : '');
export const colorFor = (p, t, a) => (a === 'HUMAN' ? COLORS.human : COLORS[p] || COLORS[t] || COLORS.human);
export const compactModel = (m, p, a) => (m ? String(m).split('/').pop() : a === 'HUMAN' ? 'human' : p || 'llm');
export const shortCost = (n) => { const v = Number(n || 0); return v === 0 ? '$0.00' : v < 0.001 ? `$${v.toFixed(4)}` : v < 1 ? `$${v.toFixed(3)}` : `$${v.toFixed(2)}`; };
export const swapText = (p) => (p?.wasSwapped || (p?.requestedModelId && p.requestedModelId !== p.modelId) || p?.upstreamProvider) ? `${p.requestedModelId || p.modelId || '?'} -> ${p.modelId || '?'}${p.upstreamProvider ? ` via ${p.upstreamProvider}` : ''}` : null;
export const spanStatus = (p, d) => p?.status || d?.status || (p?.vcsRevisionId ? 'COMMITTED' : p?.spanId ? 'TRACKED' : 'UNTRACKED');
export const el = (t, c, x, s, p) => { const n = Object.assign(document.createElement(t), p || {}); if (c) n.className = c; if (x != null) n.textContent = String(x); if (s) Object.assign(n.style, s); return n; };
export const svgIcon = (paths, sz = 14) => { const s = document.createElementNS(SVG_NS, 'svg'); Object.entries({ width: sz, height: sz, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }).forEach(([k, v]) => s.setAttribute(k, String(v))); paths.forEach((d) => { const p = document.createElementNS(SVG_NS, 'path'); p.setAttribute('d', d); s.appendChild(p); }); return s; };

/** Populates the blame file selector grouped by tracked provenance files and workspace source files. */
export function populateFileSelect(select, blame, wsFiles) {
  const tracked = blame?.availableFiles?.length ? [...blame.availableFiles] : (blame?.filePath ? [blame.filePath] : []);
  const set = new Set(tracked), wsOnly = (wsFiles || []).filter((f) => !set.has(f));
  if (blame?.filePath && !set.has(blame.filePath) && !wsOnly.includes(blame.filePath)) tracked.unshift(blame.filePath);
  const mkGroup = (label, files) => { const g = el('optgroup', null, null, null, { label }); for (const f of files) g.append(el('option', null, f, null, { value: f, selected: f === blame?.filePath })); return g; };
  select.replaceChildren(...[tracked.length ? mkGroup('Tracked Provenance Files', tracked) : null, wsOnly.length ? mkGroup('Workspace Source Files', wsOnly) : null].filter(Boolean));
  if (blame?.filePath) select.value = blame.filePath;
}

/** Renders the Provenance Inspector sidebar for the currently selected line or AST span. */
export function renderInspector(host, popover, dec, ctx) {
  const box = el('aside', 'inspector-pane card', null, { gap: '8px' }), head = el('div', 'card-header', null, { marginBottom: '2px' });
  head.append(el('h3', 'card-title', 'Provenance Inspector', { fontSize: '12px', color: 'var(--text-primary)' }), el('span', 'badge badge-gold mono', dec?.spanId ? 'TRACKED' : 'IDLE'));
  box.append(head);
  if (!popover && !dec) {
    box.append(el('p', 'muted', 'Click any tracked line or AST span card to inspect attribution, cost, AST symbol, ADRs, and DAG origin.', { margin: 0, fontSize: '12px', lineHeight: '1.5' }));
    host.replaceChildren(box); return;
  }
  const p = popover || dec, swap = swapText(p), adrs = p.linkedAdrs?.map((a) => a.title || a.id) || p.adrTitles || p.memoryNodeIds || [];
  box.style.borderTop = `2px solid ${colorFor(p.provider, dec?.themeColor, p.authorType)}`;
  const addRows = (pairs) => pairs.forEach(([k, v]) => {
    const r = el('div', null, null, { display: 'flex', justifyContent: 'space-between', gap: '8px', borderBottom: '1px solid var(--border-hairline)', paddingBottom: '5px', fontSize: '11px' });
    r.append(el('span', 'muted', k), el('span', 'mono', v ?? '—', { color: 'var(--text-primary)', textAlign: 'right', wordBreak: 'break-all' }));
    box.append(r);
  });
  addRows([['Range', `${p.filePath || ''} L${p.startLine}–L${p.endLine}`], ['Provider', p.provider || (p.authorType === 'HUMAN' ? 'human' : 'unknown')], ['Model', p.modelId || 'unattributed']]);
  if (swap) box.append(el('div', 'badge badge-openrouter mono', `Upstream Swap: ${swap}`, { whiteSpace: 'normal', borderRadius: '6px', padding: '5px 8px' }));
  addRows([['Cost', `$${Number(p.costUsd || 0).toFixed(4)}`], ['AST Symbol', p.astSymbolPath || 'module-scope'], ['Status', spanStatus(p, dec)], ['Linked ADRs', adrs.length ? adrs.join(', ') : 'None']]);
  const nodeId = p.dagJumpTarget?.nodeId || p.conversationNodeId;
  if (nodeId) {
    const btn = el('button', 'btn btn-primary mono', '[Jump to Node in DAG]', { marginTop: '4px', fontSize: '11px', fontWeight: '600', width: '100%' }, { type: 'button' });
    btn.addEventListener('click', () => ctx?.jumpToDagNode?.(nodeId));
    box.append(btn);
  }
  host.replaceChildren(box);
}

/** Renders the AST Span Summary card stack for the active file. */
export function renderSpanSummary(host, blame, activeSpanId, onSelectSpan, onJumpToLine) {
  const seen = new Set(), items = [];
  for (const dec of blame.decorations || []) if (dec.spanId && !seen.has(dec.spanId)) { seen.add(dec.spanId); items.push({ dec, pop: blame.popovers?.[dec.spanId] || null }); }
  if (!items.length) { host.replaceChildren(el('div', 'empty-state', 'No tracked AST provenance spans recorded for this file yet. Switch to Line Blame to inspect raw workspace source.')); return; }
  const stack = el('div', 'view-stack', null, { gap: '10px', minHeight: 'auto' });
  for (const { dec, pop } of items) {
    const active = dec.spanId === activeSpanId, c = colorFor(dec.provider, dec.themeColor, dec.authorType);
    const start = pop?.startLine ?? dec.startLine, end = pop?.endLine ?? dec.endLine, st = spanStatus(pop, dec), swap = swapText(pop);
    const card = el('div', `card${active ? ' card-glow' : ''}`, null, { cursor: 'pointer', borderLeft: `3px solid ${c}`, background: active ? 'rgba(245, 158, 11, 0.08)' : undefined });
    const head = el('div', 'card-header', null, { flexWrap: 'wrap', marginBottom: '8px' });
    const left = el('div', 'topbar-left', null, { flexWrap: 'wrap' }), right = el('div', 'topbar-right', null, { gap: '6px' });
    left.append(el('span', 'mono', pop?.astSymbolPath || 'module-scope', { fontWeight: '600', color: 'var(--text-primary)' }), el('span', 'badge mono', `L${start}–L${end}`));
    const jump = el('button', 'btn btn-sm btn-primary mono', '[Jump to Line]', { fontSize: '11px' }, { type: 'button' });
    jump.addEventListener('click', (e) => { e.stopPropagation(); onJumpToLine(dec.spanId, dec, start); });
    right.append(el('span', st === 'COMMITTED' ? 'badge badge-openai' : st === 'DIRTY' ? 'badge badge-gold' : 'badge', st), jump);
    head.append(left, right);
    const meta = el('div', null, null, { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' });
    meta.append(el('span', `badge ${badgeCls(dec.provider)} mono`, `${dec.provider || 'llm'} · ${compactModel(pop?.modelId || dec.modelId, dec.provider, dec.authorType)}`), el('span', 'badge mono', `$${Number(pop?.costUsd || 0).toFixed(4)}`));
    if (swap) meta.append(el('span', 'badge badge-openrouter mono', `Swap: ${swap}`));
    card.append(head, meta); card.addEventListener('click', () => onSelectSpan(dec.spanId, dec)); stack.append(card);
  }
  host.replaceChildren(stack);
}
