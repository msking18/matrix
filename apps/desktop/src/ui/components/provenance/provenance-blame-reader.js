/** @fileoverview Syntax-highlighted Provenance Blame file reader with slim gutter, AI-only filter, and line wrap. */
import { h } from '../core/dom.js';
import { highlightCodeLine } from '../core/code-highlighter.js';
import { compactModel, shortCost, spineVar } from './provenance-inspector.js';

/** Extracts unique span entries ordered by first appearance in the file. */
export function collectOrderedSpans(blame) {
  const seen = new Set();
  const spans = [];
  for (const dec of blame?.decorations || []) {
    if (dec?.spanId && !seen.has(dec.spanId)) {
      seen.add(dec.spanId);
      spans.push({ spanId: dec.spanId, dec, startLine: Number(dec.startLine) || 1 });
    }
  }
  return spans.sort((a, b) => a.startLine - b.startLine);
}

/** Renders syntax-highlighted blame lines into `host` with slim gutter and optional AI-only filtering. */
export function renderBlameReader(host, blame, activeSpanId, onSelectSpan, opts = {}) {
  const wrapped = Boolean(opts.wrapped);
  const aiOnly = Boolean(opts.aiOnly);
  const decByLine = new Map();
  for (const dec of blame?.decorations || []) {
    for (let ln = dec.startLine; ln <= dec.endLine; ln += 1) decByLine.set(ln, dec);
  }
  const total = Math.max(1, Number(blame?.totalLines || blame?.lines?.length || 0));
  const ext = blame?.filePath ? String(blame.filePath).split('.').pop() : undefined;
  const rows = [];
  let skipped = 0;

  const flushSkipped = () => {
    if (skipped > 0) {
      rows.push(h('div', { className: 'mx-blame-omitted' }, `… ${skipped} untracked line${skipped === 1 ? '' : 's'} omitted …`));
      skipped = 0;
    }
  };

  for (let ln = 1; ln <= total; ln += 1) {
    const dec = decByLine.get(ln);
    const isT = Boolean(dec?.spanId);
    if (aiOnly && !isT) { skipped += 1; continue; }
    flushSkipped();

    const pop = isT ? blame.popovers?.[dec.spanId] : null;
    const isAct = isT && dec.spanId === activeSpanId;
    const isStart = isT && ln === dec.startLine;
    const realSt = pop?.status || dec?.status || null;
    const lowConf = typeof dec?.confidence === 'number' && dec.confidence < 0.7;
    const costLabel = isT ? shortCost(pop?.costUsd) : '';
    const tip = dec?.hoverLabel || (isT ? `${dec.provider || 'llm'} · ${dec.modelId || 'llm'} · ${costLabel}${realSt ? ` [${realSt}]` : ''}` : 'Human (untracked)');

    const pillKids = [];
    if (isStart) {
      const modelTxt = compactModel(dec.modelId, dec.provider, dec.authorType);
      pillKids.push(h('span', { className: 'mx-mono mx-blame-author' }, modelTxt));
      if (realSt) {
        const dotTone = realSt === 'COMMITTED' ? 'ok' : realSt === 'DIRTY' ? 'warn' : 'active';
        pillKids.push(h('span', { className: `mx-blame-dot is-${dotTone}`, title: realSt, 'aria-label': realSt }));
      }
    } else if (isT) {
      pillKids.push(h('span', { className: 'mx-blame-cont', 'aria-hidden': 'true' }, '│'));
    }

    const codeCell = h('span', { className: 'mx-blame-code' });
    const rawLine = blame?.lines?.[ln - 1] ?? '';
    codeCell.append(rawLine ? highlightCodeLine(rawLine, ext) : document.createTextNode(' '));

    const row = h('div', {
      className: `mx-blame-row${isStart ? ' is-span-start' : ''}`,
      tabIndex: isT ? 0 : undefined,
      role: isT ? 'button' : undefined,
      dataset: {
        line: String(ln),
        active: isAct ? 'true' : undefined,
        clickable: isT ? 'true' : undefined,
        lowConf: lowConf ? 'true' : undefined,
      },
      vars: { 'mx-spine': isT ? spineVar(dec?.provider, dec?.authorType) : 'transparent' },
      onClick: isT ? () => onSelectSpan(dec.spanId, dec) : undefined,
      onKeydown: isT ? (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); onSelectSpan(dec.spanId, dec); }
      } : undefined,
    },
      h('span', { className: 'mx-blame-ln' }, String(ln)),
      h('span', { className: 'mx-blame-gutter-pill', title: tip }, pillKids),
      codeCell,
    );
    rows.push(row);
  }
  flushSkipped();

  if (aiOnly && rows.length === 0) {
    rows.push(h('div', { className: 'mx-blame-omitted' }, 'No AI-attributed lines in this file.'));
  }

  host.replaceChildren(h('div', { className: `mx-blame-pane${wrapped ? ' is-wrapped' : ''}` }, h('div', { className: 'mx-blame-rows' }, rows)));
}
