/** @fileoverview Shared 0ms floating chart tooltip and collision-free X-axis tick helpers (MX-131). */
import { h } from '../core/dom.js';

/** Creates an instant (0ms delay) floating tooltip positioned via CSS custom properties inside `wrapEl`. */
export function createChartTooltip(wrapEl) {
  const tipEl = h('div', { className: 'mx-chart-tooltip', hidden: true, 'aria-hidden': 'true' });
  wrapEl.append(tipEl);

  const position = (ev) => {
    const rect = wrapEl.getBoundingClientRect?.();
    if (!rect || !Number.isFinite(ev?.clientX) || !Number.isFinite(ev?.clientY)) return;
    const relX = ev.clientX - rect.left;
    const relY = ev.clientY - rect.top;
    const flipX = relX > rect.width * 0.62;
    const flipY = relY < 86;
    tipEl.dataset.flipX = String(flipX);
    tipEl.dataset.flipY = String(flipY);
    tipEl.style.setProperty('--mx-tip-x', `${Math.round(relX)}px`);
    tipEl.style.setProperty('--mx-tip-y', `${Math.round(relY)}px`);
  };

  const show = (ev, titleText, rows) => {
    const children = [h('div', { className: 'mx-chart-tip-title' }, titleText)];
    for (const row of rows || []) {
      children.push(h('div', { className: 'mx-chart-tip-row' },
        h('span', { className: 'mx-chart-tip-label' },
          row.tone ? h('span', { className: 'mx-legend-dot', dataset: { tone: row.tone } }) : null,
          row.label,
        ),
        h('span', { className: 'mx-mono mx-tabular mx-chart-tip-val' }, row.value),
      ));
    }
    tipEl.replaceChildren(...children);
    tipEl.hidden = false;
    position(ev);
  };

  const hide = () => {
    tipEl.hidden = true;
  };

  return { show, move: position, hide };
}

/** Computes evenly spaced X-axis label indices without colliding at the right edge. */
export function pickAxisLabelIndices(count, maxLabels = 7) {
  if (count <= 0) return [];
  if (count === 1) return [0];
  const step = Math.max(1, Math.ceil(count / maxLabels));
  const indices = [];
  for (let i = 0; i < count; i += step) indices.push(i);
  const last = count - 1;
  if (indices[indices.length - 1] !== last) {
    const minGap = Math.max(2, Math.ceil(step * 0.65));
    if (last - indices[indices.length - 1] < minGap && indices.length > 1) {
      indices[indices.length - 1] = last;
    } else {
      indices.push(last);
    }
  }
  return indices;
}

/** Harmonic-mean monotone cubic path through strictly increasing `{ x, y }` points. */
export function monotonePath(p) {
  if (p.length < 2) return '';
  const d = p.slice(1).map((b, i) => (b.y - p[i].y) / (b.x - p[i].x));
  const m = p.map((_, i) => {
    const a = d[i - 1] ?? d[i], b = d[i] ?? d[i - 1];
    return a * b <= 0 ? 0 : (2 * a * b) / (a + b);
  });
  return p.slice(1).reduce((path, b, i) => {
    const a = p[i], h = (b.x - a.x) / 3;
    return `${path}C${a.x + h},${a.y + m[i] * h} ${b.x - h},${b.y - m[i + 1] * h} ${b.x},${b.y}`;
  }, `M${p[0].x},${p[0].y}`);
}

/** Splits `{ x, y }` points on `y === null` gaps and joins monotone cubic sub-paths. */
export function buildGappedMonotonePath(points) {
  const segments = [];
  let cur = [];
  for (const pt of points) {
    if (pt.y === null || !Number.isFinite(pt.y)) {
      if (cur.length >= 2) segments.push(cur);
      cur = [];
    } else {
      cur.push(pt);
    }
  }
  if (cur.length >= 2) segments.push(cur);
  return segments.map(monotonePath).filter(Boolean).join(' ');
}

/** Builds harmonic-mean monotone cubic Bézier segments (split on `y === null` gaps) for `<canvas>`. */
export function buildMonotoneBeziers(pts) {
  const segs = [];
  let cur = [];
  for (const pt of pts) {
    if (pt.y === null || !Number.isFinite(pt.y)) { if (cur.length >= 2) segs.push(cur); cur = []; }
    else cur.push(pt);
  }
  if (cur.length >= 2) segs.push(cur);
  const curves = [];
  for (const p of segs) {
    const d = p.slice(1).map((b, i) => (b.y - p[i].y) / (b.x - p[i].x));
    const m = p.map((_, i) => {
      const a = d[i - 1] ?? d[i], b = d[i] ?? d[i - 1];
      return a * b <= 0 ? 0 : (2 * a * b) / (a + b);
    });
    for (let i = 0; i < p.length - 1; i += 1) {
      const a = p[i], b = p[i + 1], span = (b.x - a.x) / 3;
      curves.push({ x0: a.x, y0: a.y, cp1x: a.x + span, cp1y: a.y + m[i] * span, cp2x: b.x - span, cp2y: b.y - m[i + 1] * span, x1: b.x, y1: b.y });
    }
  }
  return curves;
}

/** Computes minimum pixel distance from `(px, py)` to a series's points and cubic curves. */
export function distToSeries(px, py, pts, curves) {
  let best = Infinity;
  for (const pt of pts) {
    if (pt.y !== null) { const d = Math.hypot(px - pt.x, py - pt.y); if (d < best) best = d; }
  }
  for (const c of curves) {
    if (px < Math.min(c.x0, c.x1) - 16 || px > Math.max(c.x0, c.x1) + 16) continue;
    for (let s = 0; s <= 12; s += 1) {
      const t = s / 12, mt = 1 - t;
      const x = mt * mt * mt * c.x0 + 3 * mt * mt * t * c.cp1x + 3 * mt * t * t * c.cp2x + t * t * t * c.x1;
      const y = mt * mt * mt * c.y0 + 3 * mt * mt * t * c.cp1y + 3 * mt * t * t * c.cp2y + t * t * t * c.y1;
      const d = Math.hypot(px - x, py - y);
      if (d < best) best = d;
    }
  }
  return best;
}
