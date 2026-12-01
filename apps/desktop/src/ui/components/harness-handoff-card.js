/** @fileoverview Structured, human-readable Cognitive Handoff card with Raw/Copy toggle for the Inspector. */
import { renderSafeMarkdown } from './markdown-renderer.js';

const mk = (tag, cls, text, props, css) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (props) for (const [k, v] of Object.entries(props)) { if (k.startsWith('aria-')) n.setAttribute(k, String(v)); else n[k] = v; }
  if (css) Object.assign(n.style, css);
  return n;
};

const stripHandoffTags = (raw) => String(raw || '')
  .trim()
  .replace(/^<MATRIX_COGNITIVE_HANDOFF>\s*/i, '')
  .replace(/\s*<\/MATRIX_COGNITIVE_HANDOFF>$/i, '')
  .trim();

/** Parses single-parent or multi-parent `<MATRIX_COGNITIVE_HANDOFF>` text into structured metadata and body. */
export function parseCognitiveHandoff(raw) {
  const body = stripHandoffTags(raw);
  if (!body) return { empty: true, sources: [], target: '', phase: '', model: '', files: [], anchors: [], rest: '' };
  const kv = {};
  const restLines = [];
  const sources = [];
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    const upM = trimmed.match(/^###\s+Upstream Source:\s*(.+)$/i);
    if (upM) { sources.push(upM[1].trim()); continue; }
    const kvM = trimmed.match(/^(source_node|source_phase|source_model|target_node|memory_anchors|touched_files|phase|model|reason|ancestors)\s*:\s*(.*)$/i);
    if (kvM) {
      const k = kvM[1].toLowerCase(), v = kvM[2].trim();
      if (k === 'phase' && v.includes('|')) {
        for (const part of v.split('|').map((s) => s.trim())) {
          const pm = part.match(/^(phase|model|reason)\s*:\s*(.+)$/i);
          if (pm) kv[pm[1].toLowerCase()] = pm[2].trim();
        }
      } else kv[k] = v;
      continue;
    }
    if (!/^Upstream handoff context\./i.test(trimmed)) restLines.push(line);
  }
  if (kv.source_node && !sources.includes(kv.source_node)) sources.unshift(kv.source_node);
  const splitList = (s) => (!s || /^none$/i.test(s)) ? [] : s.split(',').map((x) => x.trim()).filter(Boolean);
  return {
    empty: false,
    sources,
    target: kv.target_node || '',
    phase: kv.source_phase || kv.phase || '',
    model: kv.source_model || kv.model || '',
    reason: kv.reason || '',
    files: splitList(kv.touched_files),
    anchors: splitList(kv.memory_anchors),
    ancestors: splitList(kv.ancestors),
    rest: restLines.join('\n').trim(),
  };
}

/** Builds a scannable Cognitive Handoff card with a Raw/Formatted toggle and Copy button. */
export function buildCognitiveHandoffCard(rawHandoff, ctx) {
  const raw = String(rawHandoff || '').trim();
  const wrap = mk('div', 'handoff-card');
  const head = mk('div', 'handoff-card-head');
  const title = mk('span', 'badge badge-gold mono', 'COGNITIVE HANDOFF');
  const acts = mk('div', null, null, null, { display: 'flex', alignItems: 'center', gap: '4px' });
  let showRaw = false;
  const rawBtn = mk('button', 'btn btn-xs btn-ghost', 'Raw', { type: 'button', title: 'Toggle raw handoff packet' });
  const copyBtn = mk('button', 'btn btn-xs btn-ghost', 'Copy', { type: 'button', title: 'Copy raw handoff' });
  copyBtn.addEventListener('click', () => {
    if (!raw) return;
    void navigator.clipboard?.writeText(raw).then(() => ctx?.showToast?.('Handoff copied'));
  });
  acts.append(rawBtn, copyBtn);
  head.append(title, acts);
  wrap.append(head);

  const parsed = parseCognitiveHandoff(raw);
  if (parsed.empty) {
    wrap.append(mk('div', 'muted mono', 'No cognitive handoff packet attached yet.', null, { fontSize: '11px', padding: '4px 2px' }));
    rawBtn.disabled = true; copyBtn.disabled = true;
    return wrap;
  }

  const formattedBox = mk('div', 'handoff-card-body');
  if (parsed.sources.length || parsed.target) {
    const route = mk('div', 'handoff-route');
    const srcText = parsed.sources.length ? parsed.sources.join(', ') : 'Upstream';
    route.append(mk('span', 'handoff-node mono', srcText, { title: srcText }));
    if (parsed.target) route.append(mk('span', 'muted', '→'), mk('span', 'handoff-node is-target mono', parsed.target, { title: parsed.target }));
    formattedBox.append(route);
  }

  if (parsed.phase || parsed.model || parsed.reason) {
    const pills = mk('div', 'handoff-pills');
    if (parsed.phase) pills.append(mk('span', 'badge badge-gold mono', parsed.phase));
    if (parsed.model) pills.append(mk('span', 'badge badge-gemini mono', parsed.model));
    if (parsed.reason) pills.append(mk('span', 'badge mono', parsed.reason));
    formattedBox.append(pills);
  }

  if (parsed.files.length) {
    const fRow = mk('div', 'handoff-meta-group');
    fRow.append(mk('div', 'handoff-meta-lbl mono', `Touched Files (${parsed.files.length})`));
    const chips = mk('div', 'handoff-pills');
    for (const f of parsed.files) chips.append(mk('span', 'handoff-chip mono', f, { title: f }));
    fRow.append(chips);
    formattedBox.append(fRow);
  }

  if (parsed.anchors.length) {
    const aRow = mk('div', 'handoff-meta-group');
    aRow.append(mk('div', 'handoff-meta-lbl mono', 'Memory Anchors'));
    const chips = mk('div', 'handoff-pills');
    for (const a of parsed.anchors) chips.append(mk('span', 'handoff-chip mono', a));
    aRow.append(chips);
    formattedBox.append(aRow);
  }

  if (parsed.ancestors?.length) {
    const anRow = mk('div', 'handoff-meta-group');
    anRow.append(mk('div', 'handoff-meta-lbl mono', 'Ancestors'));
    const chips = mk('div', 'handoff-pills');
    for (const a of parsed.ancestors) chips.append(mk('span', 'handoff-chip mono', a, { title: a }));
    anRow.append(chips);
    formattedBox.append(anRow);
  }

  if (parsed.rest) {
    const md = mk('div', 'mem-md-body', null, null, { maxHeight: '190px', fontSize: '11.5px' });
    md.append(renderSafeMarkdown(parsed.rest));
    formattedBox.append(md);
  }

  const rawPre = mk('pre', 'wb-terminal-out handoff-raw', raw, null, { display: 'none', maxHeight: '240px', whiteSpace: 'pre-wrap' });
  rawBtn.addEventListener('click', () => {
    showRaw = !showRaw;
    rawBtn.classList.toggle('btn-primary', showRaw);
    formattedBox.style.display = showRaw ? 'none' : 'flex';
    rawPre.style.display = showRaw ? 'block' : 'none';
  });

  wrap.append(formattedBox, rawPre);
  return wrap;
}
