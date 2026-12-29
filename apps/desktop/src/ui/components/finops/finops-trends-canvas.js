/** @fileoverview 2x supersampled <canvas> Per-Model Trends line chart with monotone cubic curves & 0ms tooltips (MX-131). */
import { h } from '../core/dom.js';
import { mxEmptyState, mxSegmented } from '../core/mx-primitives.js';
import { buildMonotoneBeziers, createChartTooltip, distToSeries, formatConciseAxisLabel, pickAxisLabelIndices } from './finops-chart-tooltip.helper.js';

const CHART_VARS = ['--mx-chart-1', '--mx-chart-2', '--mx-chart-3', '--mx-chart-4', '--mx-chart-5', '--mx-chart-6'];
const CHART_TONES = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'];
const CHART_HEIGHT = 224;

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

function seriesPalette(model, idx) {
  if (model.modelId === 'Other') return { cssVar: '--mx-ink-3', tone: 'muted' };
  const slot = idx % CHART_VARS.length;
  return { cssVar: CHART_VARS[slot], tone: CHART_TONES[slot] };
}

function readToken(el, name, fallback = 'currentColor') {
  if (typeof getComputedStyle !== 'function') return fallback;
  return getComputedStyle(el).getPropertyValue(name).trim() || fallback;
}

/** Builds a 2x supersampled `<canvas>` Per-Model Trends line graph with hover focus & 0ms tooltips. */
export function buildModelInsightsChart(modelTrendSeries, timeframe) {
  const series = modelTrendSeries?.models || [];
  const labels = modelTrendSeries?.labels || [];
  let metric = 'spend';
  let activeIdx = null;
  let lastW = 680;
  let layout = null;

  const wrap = h('div', { className: 'mx-usage-chart-wrap' });
  const legendHost = h('div', { className: 'mx-chart-legend' });
  const legendItems = [];

  const measureW = () => {
    const w = Math.round(wrap.getBoundingClientRect?.().width || wrap.clientWidth || 0);
    return w >= 240 ? w : 680;
  };

  const valsOf = (m) => (metric === 'tokens'
    ? m.tokensByBucket
    : metric === 'cache'
      ? m.cacheHitByBucket.map((r) => (r === null || r === undefined ? null : r * 100))
      : m.spendByBucket);

  const fmtExact = (v) => (v === null || v === undefined
    ? '—'
    : metric === 'spend'
      ? `$${Number(v).toFixed(4)}`
      : metric === 'cache'
        ? `${Number(v).toFixed(1)}%`
        : `${Math.round(Number(v)).toLocaleString()} tok`);

  const draw = () => {
    if (!layout) return;
    const { canvas, W, H, PL, PR, PT, PB, maxVal, fmtY, rendered } = layout;
    const dpr = Math.max(2, (typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1) * 2);
    const bw = Math.round(W * dpr);
    const bh = Math.round(H * dpr);
    if (canvas.width !== bw || canvas.height !== bh) {
      canvas.width = bw;
      canvas.height = bh;
      canvas.style.setProperty('width', `${W}px`);
      canvas.style.setProperty('height', `${H}px`);
    }
    const ctx = canvas.getContext?.('2d');
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    const ph = H - PT - PB;
    const gridColor = readToken(wrap, '--mx-line-subtle');
    const inkColor = readToken(wrap, '--mx-ink-2');
    const monoFont = readToken(wrap, '--mx-font-mono', 'monospace');

    ctx.font = `11px ${monoFont}`;
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 1;
    for (let i = 0; i <= 4; i += 1) {
      const y = Math.round(PT + (ph * i) / 4) + 0.5;
      ctx.strokeStyle = gridColor;
      ctx.beginPath();
      ctx.moveTo(PL, y);
      ctx.lineTo(W - PR, y);
      ctx.stroke();

      ctx.fillStyle = inkColor;
      ctx.textAlign = 'right';
      ctx.fillText(fmtY(maxVal * (1 - i / 4)), PL - 8, y);
    }

    const axisLabels = labels.map((l) => formatConciseAxisLabel(l, labels));
    const estLabelW = Math.max(44, Math.max(5, ...axisLabels.map((l) => l.length)) * 7.2);
    const tickSet = new Set(pickAxisLabelIndices(labels.length, 7, { plotWidth: W - PL - PR, labelWidth: estLabelW, minGapPx: 20 }));
    ctx.fillStyle = inkColor;
    ctx.textBaseline = 'alphabetic';
    axisLabels.forEach((lbl, idx) => {
      if (!tickSet.has(idx)) return;
      ctx.textAlign = idx === labels.length - 1 ? 'right' : idx === 0 ? 'left' : 'center';
      ctx.fillText(lbl, layout.xOf(idx), H - 10);
    });

    const hasHover = activeIdx !== null && activeIdx !== undefined;
    const order = rendered.map((_, i) => i).sort((a, b) => (a === activeIdx ? 1 : b === activeIdx ? -1 : a - b));
    for (const sIdx of order) {
      const item = rendered[sIdx];
      const isAct = sIdx === activeIdx;
      const stroke = readToken(wrap, item.cssVar);
      ctx.save();
      ctx.globalAlpha = hasHover ? (isAct ? 1 : 0.22) : 1;
      ctx.strokeStyle = stroke;
      ctx.fillStyle = stroke;
      ctx.lineWidth = isAct ? 2.6 : 2;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      if (item.curves.length > 0) {
        ctx.beginPath();
        let prevEndX = null, prevEndY = null;
        for (const c of item.curves) {
          if (prevEndX !== c.x0 || prevEndY !== c.y0) ctx.moveTo(c.x0, c.y0);
          ctx.bezierCurveTo(c.cp1x, c.cp1y, c.cp2x, c.cp2y, c.x1, c.y1);
          prevEndX = c.x1;
          prevEndY = c.y1;
        }
        ctx.stroke();
      }

      const r = isAct ? 3.8 : labels.length > 18 ? 2.5 : 3.2;
      for (const pt of item.pts) {
        if (pt.y === null) continue;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }
  };

  const renderChart = () => {
    if (!labels.length || !series.length) {
      layout = null;
      wrap.replaceChildren(mxEmptyState({ title: 'No per-model trend data', description: 'Run turns across models to compare trends over time.' }));
      legendHost.replaceChildren();
      return;
    }
    const allNums = series.flatMap((m) => valsOf(m).filter((v) => v !== null && Number.isFinite(v)));
    const maxRaw = Math.max(...allNums, metric === 'cache' ? 100 : 0.0001);
    const maxVal = metric === 'cache' ? 100 : niceCeil(maxRaw);
    const fmtY = (v) => (metric === 'spend' ? (v <= 0 ? '$0' : `$${maxVal < 0.4 ? v.toFixed(4) : v.toFixed(2)}`) : metric === 'cache' ? `${Math.round(v)}%` : fmtCompact(v));

    const [W, H, PL, PR, PT, PB] = [measureW(), CHART_HEIGHT, 64, 24, 14, 32];
    lastW = W;
    const pw = W - PL - PR;
    const ph = H - PT - PB;
    const xOf = (idx) => (labels.length === 1 ? PL + pw / 2 : PL + (pw * idx) / (labels.length - 1));
    const yOf = (val) => PT + ph - (Math.max(0, Math.min(maxVal, val)) / maxVal) * ph;

    const canvas = h('canvas', { className: 'mx-usage-chart-canvas', role: 'img', 'aria-label': 'Per-model trend line graph' });
    wrap.replaceChildren(canvas);
    const tip = createChartTooltip(wrap);

    const rendered = series.map((m, sIdx) => {
      const { cssVar, tone } = seriesPalette(m, sIdx);
      const vals = valsOf(m);
      const pts = vals.map((v, i) => ({ x: xOf(i), y: v === null ? null : yOf(v) }));
      return { model: m, cssVar, tone, vals, pts, curves: buildMonotoneBeziers(pts) };
    });

    layout = { canvas, W, H, PL, PR, PT, PB, maxVal, fmtY, xOf, rendered };

    const syncLegend = () => {
      legendItems.forEach((li, i) => li.classList.toggle('is-active', i === activeIdx));
    };

    const setActive = (nextIdx) => {
      if (activeIdx === nextIdx) return;
      activeIdx = nextIdx;
      canvas.classList.toggle('is-pointer', activeIdx !== null);
      syncLegend();
      draw();
      if (activeIdx === null) tip.hide();
    };

    canvas.addEventListener('pointermove', (ev) => {
      const rect = canvas.getBoundingClientRect?.();
      if (!rect || rect.width <= 0) return;
      const rx = ev.clientX - rect.left;
      const ry = ev.clientY - rect.top;
      let bestIdx = null;
      let bestDist = 14;
      rendered.forEach((item, idx) => {
        const d = distToSeries(rx, ry, item.pts, item.curves);
        if (d < bestDist) { bestDist = d; bestIdx = idx; }
      });
      setActive(bestIdx);
      if (bestIdx !== null) {
        const item = rendered[bestIdx];
        const bi = labels.length <= 1 ? 0 : Math.round(Math.max(0, Math.min(1, (rx - PL) / pw)) * (labels.length - 1));
        tip.show(ev, item.model.modelId, [{ tone: item.tone, label: labels[bi], value: fmtExact(item.vals[bi]) }]);
      }
    });
    canvas.addEventListener('pointerleave', () => setActive(null));

    legendItems.length = 0;
    series.forEach((m, sIdx) => {
      const { tone } = seriesPalette(m, sIdx);
      legendItems.push(h('button', {
        type: 'button',
        className: 'mx-legend-item mx-legend-btn',
        onPointerenter: () => setActive(sIdx),
        onPointerleave: () => setActive(null),
      }, h('span', { className: 'mx-legend-dot', dataset: { tone } }), m.modelId));
    });
    legendHost.replaceChildren(...legendItems);
    draw();
  };

  const head = h('div', { className: 'mx-tool-head' },
    h('h3', { className: 'mx-sec-title' }, 'Per-Model Trends'),
    mxSegmented({
      ariaLabel: 'Model trend metric',
      value: metric,
      items: [['spend', 'Spend ($)'], ['tokens', 'Tokens'], ['cache', 'Cache Hit %']],
      onChange: (id) => { metric = id; activeIdx = null; renderChart(); },
    }),
  );

  renderChart();
  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver((entries) => {
      if (!wrap.isConnected) { ro.disconnect(); return; }
      const nextW = Math.round(entries[0]?.contentRect?.width || 0);
      if (nextW >= 240 && nextW !== lastW) renderChart();
    });
    ro.observe(wrap);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => { if (wrap.isConnected && measureW() !== lastW) renderChart(); });
    }
  }
  return h('section', { className: 'mx-tool-card', dataset: { timeframe: timeframe || 'all' } }, head, wrap, legendHost);
}
