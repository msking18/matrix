/** @fileoverview Pure-SVG stacked token bar chart and re-exported 2x <canvas> per-model trend chart (MX-131). */
import { h } from '../core/dom.js';
import { mxEmptyState } from '../core/mx-primitives.js';
import { createChartTooltip, formatConciseAxisLabel, pickAxisLabelIndices } from './finops-chart-tooltip.helper.js';

export { buildModelInsightsChart } from './finops-trends-canvas.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const CHART_HEIGHT = 224;

const TOKEN_SEGMENTS = [
  ['cachedReadTokens', '--mx-ok', 'ok', 'Cached Read'],
  ['cachedWriteTokens', '--mx-chart-5', 'c5', 'Cached Write'],
  ['inputTokens', '--mx-chart-1', 'c1', 'Uncached Input'],
  ['outputTokens', '--mx-chart-3', 'c3', 'Output'],
  ['reasoningTokens', '--mx-chart-4', 'c4', 'Reasoning'],
];

function svgEl(tag, attrs = {}, text = '') {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) el.setAttribute(k === 'className' ? 'class' : k, String(v));
  }
  if (text) el.textContent = text;
  return el;
}

function niceCeil(val) {
  if (!Number.isFinite(val) || val <= 0) return 1;
  const rawStep = (val * 1.1) / 4;
  const exp = Math.floor(Math.log10(rawStep));
  const mag = 10 ** exp;
  const norm = rawStep / mag;
  const niceStep = (norm <= 1 ? 1 : norm <= 1.25 ? 1.25 : norm <= 1.5 ? 1.5 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 3 ? 3 : norm <= 4 ? 4 : norm <= 5 ? 5 : norm <= 6 ? 6 : norm <= 8 ? 8 : 10) * mag;
  return niceStep * 4;
}

function fmtCompact(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(Math.round(v));
}

function measureWidth(wrap) {
  const w = Math.round(wrap.getBoundingClientRect?.().width || wrap.clientWidth || 0);
  return w >= 240 ? w : 680;
}

function observeResize(wrap, redraw) {
  if (typeof ResizeObserver !== 'function') return;
  let lastW = measureWidth(wrap);
  const ro = new ResizeObserver((entries) => {
    if (!wrap.isConnected) { ro.disconnect(); return; }
    const nextW = Math.round(entries[0]?.contentRect?.width || 0);
    if (nextW >= 240 && nextW !== lastW) {
      lastW = nextW;
      redraw();
    }
  });
  ro.observe(wrap);
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      if (!wrap.isConnected) return;
      const w = measureWidth(wrap);
      if (w !== lastW) { lastW = w; redraw(); }
    });
  }
}

/** Builds a pure-SVG stacked bar chart with pixel-exact viewBox, min visible small-stack heights & 0ms tooltips. */
export function buildTokenStackChart(buckets, timeframe) {
  const list = Array.isArray(buckets) ? buckets : [];
  const head = h('div', { className: 'mx-tool-head' },
    h('h3', { className: 'mx-sec-title' }, 'Token Composition (Stacked)'),
    h('span', { className: 'mx-tag' }, `${list.length} buckets · ${timeframe || 'all'}`),
  );
  if (!list.length) {
    return h('section', { className: 'mx-tool-card' }, head, mxEmptyState({ title: 'No token series yet', description: 'Send a prompt to populate stacked token analytics.' }));
  }

  const wrap = h('div', { className: 'mx-usage-chart-wrap' });
  const render = () => {
    const [W, H, PL, PR, PT, PB] = [measureWidth(wrap), CHART_HEIGHT, 56, 24, 14, 32];
    const pw = W - PL - PR;
    const ph = H - PT - PB;
    const bucketTotals = list.map((b) => TOKEN_SEGMENTS.reduce((sum, [k]) => sum + Math.max(0, Number(b[k] || 0)), 0));
    const maxVal = niceCeil(Math.max(...bucketTotals, 1));

    const svg = svgEl('svg', { class: 'mx-usage-chart-svg mx-stack-svg', width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Stacked token composition chart' });
    wrap.replaceChildren(svg);
    const tip = createChartTooltip(wrap);

    for (let i = 0; i <= 4; i += 1) {
      const y = Math.round(PT + (ph * i) / 4) + 0.5;
      svg.appendChild(svgEl('line', { x1: PL, y1: y, x2: W - PR, y2: y, stroke: 'var(--mx-line-subtle)', 'stroke-width': 1, 'shape-rendering': 'crispEdges' }));
      svg.appendChild(svgEl('text', { x: PL - 8, y: y + 4, 'text-anchor': 'end', fill: 'var(--mx-ink-2)', 'font-size': 11, 'font-family': 'var(--mx-font-mono)' }, fmtCompact(maxVal * (1 - i / 4))));
    }

    const slotW = pw / list.length;
    const barW = Math.max(6, Math.min(34, slotW * 0.68));
    const rawLabels = list.map((b) => b.label);
    const axisLabels = rawLabels.map((l) => formatConciseAxisLabel(l, rawLabels));
    const estLabelW = Math.max(44, Math.max(5, ...axisLabels.map((l) => l.length)) * 7.2);
    const tickSet = new Set(pickAxisLabelIndices(list.length, 7, { plotWidth: pw, labelWidth: estLabelW, minGapPx: 20 }));
    const colGroups = [];
    const clearHover = () => {
      svg.classList.remove('is-hovering');
      for (const cg of colGroups) cg.classList.remove('is-active');
      tip.hide();
    };

    list.forEach((b, idx) => {
      const slotX = PL + slotW * idx;
      const cx = slotX + slotW / 2;
      const x = cx - barW / 2;
      const total = bucketTotals[idx];
      const g = svgEl('g', { class: 'mx-stack-col', 'data-idx': idx });
      const nonZero = TOKEN_SEGMENTS
        .map(([key, colorVar, tone, lbl]) => ({ key, colorVar, tone, lbl, val: Math.max(0, Number(b[key] || 0)) }))
        .filter((s) => s.val > 0);

      if (nonZero.length > 0) {
        const scaled = nonZero.map((s) => Math.max(2, (s.val / maxVal) * ph));
        const sumScaled = scaled.reduce((a, c) => a + c, 0);
        const minTotal = Math.max(4, nonZero.length * 2);
        const targetTotal = Math.min(ph, Math.max(minTotal, sumScaled));
        const scaleFix = sumScaled > targetTotal ? targetTotal / sumScaled : 1;
        let curY = PT + ph;
        nonZero.forEach((s, si) => {
          const segH = Math.max(2, scaled[si] * scaleFix);
          curY -= segH;
          g.appendChild(svgEl('rect', { class: 'mx-stack-seg', x, y: curY, width: barW, height: segH, fill: `var(${s.colorVar})`, rx: 1 }));
        });
        const hitTop = Math.max(PT, curY - 4);
        const hitHeight = Math.max(10, (PT + ph) - hitTop);
        g.appendChild(svgEl('rect', { class: 'mx-stack-hl', x: x - 3, y: Math.max(PT, curY - 3), width: barW + 6, height: Math.max(8, (PT + ph) - Math.max(PT, curY - 3)), rx: 3 }));
        const hit = svgEl('rect', { class: 'mx-stack-hit', x: x - 2, y: hitTop, width: barW + 4, height: hitHeight, fill: 'transparent' });
        const rows = [
          { label: 'Total', value: `${total.toLocaleString()} tok` },
          ...nonZero.slice().reverse().map((s) => ({
            tone: s.tone,
            label: s.lbl,
            value: `${s.val.toLocaleString()} (${total > 0 ? ((s.val / total) * 100).toFixed(1) : '0.0'}%)`,
          })),
        ];
        hit.addEventListener('pointerenter', (ev) => {
          svg.classList.add('is-hovering');
          for (const cg of colGroups) cg.classList.toggle('is-active', cg === g);
          tip.show(ev, `${b.label}`, rows);
        });
        hit.addEventListener('pointermove', (ev) => tip.move(ev));
        hit.addEventListener('pointerleave', clearHover);
        g.appendChild(hit);
      }
      colGroups.push(g);
      svg.appendChild(g);

      if (tickSet.has(idx)) {
        const anchor = idx === list.length - 1 ? 'end' : idx === 0 ? 'start' : 'middle';
        const lx = idx === list.length - 1 ? Math.min(W - 4, cx + slotW * 0.35) : idx === 0 ? Math.max(PL, cx - slotW * 0.35) : cx;
        svg.appendChild(svgEl('text', { x: lx, y: H - 10, 'text-anchor': anchor, fill: 'var(--mx-ink-2)', 'font-size': 11, 'font-family': 'var(--mx-font-mono)' }, axisLabels[idx]));
      }
    });
    svg.addEventListener('pointerleave', clearHover);
  };

  render();
  observeResize(wrap, render);

  const legend = h('div', { className: 'mx-chart-legend' },
    TOKEN_SEGMENTS.map(([, , tone, lbl]) => h('span', { className: 'mx-legend-item' },
      h('span', { className: 'mx-legend-dot', dataset: { tone } }),
      lbl,
    )),
  );
  return h('section', { className: 'mx-tool-card' }, head, wrap, legend);
}
