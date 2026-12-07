/** @fileoverview Data-driven, non-clipping SVG FinOps sparkline and spend/token velocity chart. */

const SVG_NS = 'http://www.w3.org/2000/svg';
const svgEl = (tag, attrs, kids = []) => {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, String(v));
  for (const c of kids) n.appendChild(c);
  return n;
};
const el = (tag, cls, text, styles) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (styles) Object.assign(n.style, styles);
  return n;
};
const fmtUsd = (n) => (n >= 1 ? `$${n.toFixed(2)}` : `$${n.toFixed(4)}`);
const niceCeiling = (val, steps = 4, floor = 0.0004) => {
  const target = Math.max(floor, Number(val || 0)) / steps;
  const pow = 10 ** Math.floor(Math.log10(target));
  const frac = target / pow;
  const nice = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 2.5 ? 2.5 : frac <= 5 ? 5 : 10;
  return nice * pow * steps;
};
const fmtUsdTick = (n, maxVal) => {
  if (n <= 0) return '$0';
  if (maxVal >= 1) return `$${n.toFixed(2)}`;
  const step = maxVal / 4;
  return `$${n.toFixed(Math.round(step * 10000) !== step * 10000 && maxVal < 0.01 ? 5 : 4)}`;
};
const fmtTokTick = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k` : String(Math.round(n)));

/** Builds a padded, non-clipping spend sparkline driven by real `spendSeries` points. */
export function buildSpendSparkline(series) {
  const wrap = el('div', 'finops-spark-wrap');
  const pts = Array.isArray(series) ? series : [];
  const [W, H, px, py] = [320, 42, 8, 6];
  const innerW = W - px * 2, innerH = H - py * 2;
  const gradId = `finops-sp-${Math.random().toString(36).slice(2, 7)}`;
  const grad = svgEl('linearGradient', { id: gradId, x1: '0', y1: '0', x2: '0', y2: '1' }, [
    svgEl('stop', { offset: '0%', 'stop-color': '#F59E0B', 'stop-opacity': '0.32' }),
    svgEl('stop', { offset: '100%', 'stop-color': '#F59E0B', 'stop-opacity': '0' }),
  ]);

  if (!pts.length) {
    const baseY = H - py;
    const svg = svgEl('svg', { class: 'finops-chart-svg', viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'xMidYMid meet' }, [
      svgEl('line', { x1: px, y1: baseY, x2: W - px, y2: baseY, stroke: 'rgba(245,158,11,0.35)', 'stroke-width': '1.5', 'stroke-dasharray': '3 3' }),
    ]);
    wrap.appendChild(svg);
    return wrap;
  }

  const maxV = Math.max(0.0001, ...pts.map((p) => Number(p.spendUsd || 0)));
  const coords = pts.map((p, i) => {
    const x = pts.length === 1 ? W / 2 : px + (i / (pts.length - 1)) * innerW;
    const y = py + innerH - (Math.max(0, Number(p.spendUsd || 0)) / maxV) * innerH;
    return [Number(x.toFixed(2)), Number(y.toFixed(2))];
  });
  const lineD = coords.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x},${y}`).join(' ');
  const areaD = coords.length > 1
    ? `${lineD} L${coords[coords.length - 1][0]},${H - py} L${coords[0][0]},${H - py} Z`
    : '';
  const last = coords[coords.length - 1];
  const kids = [svgEl('defs', {}, [grad])];
  if (areaD) kids.push(svgEl('path', { d: areaD, fill: `url(#${gradId})` }));
  if (coords.length > 1) kids.push(svgEl('path', { d: lineD, fill: 'none', stroke: '#F59E0B', 'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
  kids.push(svgEl('circle', { cx: last[0], cy: last[1], r: '3', fill: '#F59E0B', stroke: '#140D02', 'stroke-width': '1' }));
  wrap.appendChild(svgEl('svg', { class: 'finops-chart-svg', viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'xMidYMid meet' }, kids));
  return wrap;
}

/** Builds a full-width padded FinOps Spend & Token Velocity SVG chart that never clips axes or markers. */
export function buildSpendVelocityChart(series, timeframe) {
  const pts = Array.isArray(series) ? series : [];
  const card = el('div', 'card');
  const head = el('div', 'card-header');
  const totalUsd = pts.reduce((a, p) => a + Number(p.spendUsd || 0), 0);
  const totalTok = pts.reduce((a, p) => a + Number(p.tokens || 0), 0);
  head.append(
    el('h3', 'card-title', 'Spend & Token Velocity Telemetry'),
    el('span', 'badge badge-gold mono', `${pts.length} bucket(s) · ${fmtUsd(totalUsd)} · ${totalTok.toLocaleString()} tok · ${String(timeframe || 'live').toUpperCase()}`),
  );
  card.appendChild(head);

  if (!pts.length) {
    card.appendChild(el('div', 'empty-state', 'No spend telemetry recorded in the selected timeframe.'));
    return card;
  }

  const [W, H, mL, mR, mT, mB, steps] = [680, 200, 68, 56, 26, 32, 4];
  const [pW, pH] = [W - mL - mR, H - mT - mB];
  const maxUsd = niceCeiling(Math.max(0, ...pts.map((p) => Number(p.spendUsd || 0))), steps, 0.0004);
  const maxTok = niceCeiling(Math.max(0, ...pts.map((p) => Number(p.tokens || 0))), steps, 4);
  const gradId = `finops-vel-${Math.random().toString(36).slice(2, 7)}`;

  const kids = [
    svgEl('defs', {}, [
      svgEl('linearGradient', { id: gradId, x1: '0', y1: '0', x2: '0', y2: '1' }, [
        svgEl('stop', { offset: '0%', 'stop-color': '#F59E0B', 'stop-opacity': '0.30' }),
        svgEl('stop', { offset: '100%', 'stop-color': '#F59E0B', 'stop-opacity': '0.02' }),
      ]),
    ]),
    svgEl('circle', { cx: mL + 4, cy: 12, r: '3.5', fill: '#F59E0B' }),
    Object.assign(svgEl('text', { x: mL + 12, y: 15, fill: '#B5ADA2', 'font-size': '10', 'font-family': 'var(--font-mono)' }), { textContent: 'Spend (USD)' }),
    svgEl('rect', { x: mL + 92, y: 8, width: '9', height: '8', rx: '1.5', fill: 'rgba(56, 189, 248, 0.35)', stroke: 'rgba(56, 189, 248, 0.65)', 'stroke-width': '0.8' }),
    Object.assign(svgEl('text', { x: mL + 106, y: 15, fill: '#7DD3FC', 'font-size': '10', 'font-family': 'var(--font-mono)' }), { textContent: 'Tokens' }),
  ];

  for (let step = 0; step <= steps; step += 1) {
    const ratio = step / steps;
    const y = mT + pH - ratio * pH;
    kids.push(svgEl('line', { x1: mL, y1: y.toFixed(1), x2: W - mR, y2: y.toFixed(1), stroke: 'rgba(247,244,239,0.08)', 'stroke-width': '1' }));
    kids.push(Object.assign(svgEl('text', { x: mL - 8, y: (y + 3.5).toFixed(1), fill: '#B5ADA2', 'font-size': '10', 'font-family': 'var(--font-mono)', 'text-anchor': 'end' }), { textContent: fmtUsdTick(maxUsd * ratio, maxUsd) }));
    kids.push(Object.assign(svgEl('text', { x: W - mR + 8, y: (y + 3.5).toFixed(1), fill: '#38BDF8', opacity: '0.85', 'font-size': '10', 'font-family': 'var(--font-mono)', 'text-anchor': 'start' }), { textContent: fmtTokTick(maxTok * ratio) }));
  }

  const barW = Math.max(2, Math.min(28, (pW / Math.max(1, pts.length)) * 0.55));
  const xPad = Math.max(barW / 2 + 12, 24);
  const spanW = Math.max(1, pW - xPad * 2);
  const coords = pts.map((p, i) => {
    const x = pts.length === 1 ? mL + pW / 2 : mL + xPad + (i / (pts.length - 1)) * spanW;
    const y = mT + pH - (Math.max(0, Number(p.spendUsd || 0)) / maxUsd) * pH;
    const tok = Math.max(0, Number(p.tokens || 0));
    const barH = tok > 0 ? Math.max(2, (tok / maxTok) * (pH * 0.85)) : 0;
    return { x, y, barH, tok, p };
  });

  for (const c of coords) {
    if (c.barH <= 0) continue;
    const tip = Object.assign(svgEl('title'), { textContent: `${c.p.label}: ${c.tok.toLocaleString()} tok` });
    kids.push(svgEl('rect', {
      x: (c.x - barW / 2).toFixed(1), y: (mT + pH - c.barH).toFixed(1),
      width: barW.toFixed(1), height: c.barH.toFixed(1),
      rx: '2', fill: 'rgba(56, 189, 248, 0.22)', stroke: 'rgba(56, 189, 248, 0.45)', 'stroke-width': '0.7',
    }, [tip]));
  }

  if (coords.length > 1) {
    const lineD = coords.map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
    const areaD = `${lineD} L${coords[coords.length - 1].x.toFixed(1)},${mT + pH} L${coords[0].x.toFixed(1)},${mT + pH} Z`;
    kids.push(
      svgEl('path', { d: areaD, fill: `url(#${gradId})` }),
      svgEl('path', { d: lineD, fill: 'none', stroke: '#F59E0B', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }),
    );
  }

  const maxLblLen = Math.max(5, ...coords.map((c) => String(c.p.label || '').length));
  const estLabelW = Math.max(46, maxLblLen * 6.4), minGap = estLabelW + 14;
  const labelStep = Math.max(1, Math.ceil((coords.length * minGap) / Math.max(1, spanW)));
  const tickSet = new Set();
  let lastTickX = -Infinity;
  for (let i = 0; i < coords.length; i += labelStep) { tickSet.add(i); lastTickX = coords[i].x; }
  if (coords.length > 1 && !tickSet.has(coords.length - 1)) {
    const lastIdx = coords.length - 1;
    if (coords[lastIdx].x - lastTickX >= minGap) tickSet.add(lastIdx);
    else if (tickSet.size > 1) { tickSet.delete([...tickSet].pop()); tickSet.add(lastIdx); }
  }
  coords.forEach((c, i) => {
    const tip = Object.assign(svgEl('title'), { textContent: `${c.p.label}: ${fmtUsd(Number(c.p.spendUsd || 0))} · ${c.tok.toLocaleString()} tok` });
    kids.push(svgEl('circle', { cx: c.x.toFixed(1), cy: c.y.toFixed(1), r: '3.6', fill: '#F59E0B', stroke: '#140D02', 'stroke-width': '1.2' }, [tip]));
    if (tickSet.has(i)) {
      const anchor = i === 0 && c.x - estLabelW / 2 < mL ? 'start' : i === coords.length - 1 && c.x + estLabelW / 2 > W - mR ? 'end' : 'middle';
      const lx = anchor === 'start' ? Math.max(mL, c.x - 4) : anchor === 'end' ? Math.min(W - mR, c.x + 4) : c.x;
      kids.push(Object.assign(svgEl('text', { x: lx.toFixed(1), y: H - 10, fill: '#B5ADA2', 'font-size': '10', 'font-family': 'var(--font-mono)', 'text-anchor': anchor }), { textContent: c.p.label }));
    }
  });

  const wrap = el('div', 'finops-chart-wrap');
  wrap.appendChild(svgEl('svg', { class: 'finops-chart-svg', viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'xMidYMid meet', role: 'img', 'aria-label': 'FinOps spend and token velocity chart' }, kids));
  card.appendChild(wrap);
  return card;
}
