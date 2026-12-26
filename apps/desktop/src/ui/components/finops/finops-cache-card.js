/** @fileoverview Prompt cache efficiency KPI card & per-model cache hit summary (MX-131). */
import { h } from '../core/dom.js';
import { mxEmptyState, mxProviderChip } from '../core/mx-primitives.js';

const fmtUsd = (n) => {
  const v = Number(n || 0);
  if (v > 0 && v < 0.0001) return '<$0.0001';
  return `$${v.toFixed(4)}`;
};
const fmtSavings = (n) => {
  const v = Number(n || 0);
  if (v > 0 && v < 0.0001) return '-<$0.0001';
  return `-${fmtUsd(v)}`;
};
const fmtPct = (ratio) => `${(Number(ratio || 0) * 100).toFixed(1)}%`;

function svgSeg(widthPct, xPct, colorVar, label) {
  const ns = 'http://www.w3.org/2000/svg';
  const r = document.createElementNS(ns, 'rect');
  r.setAttribute('x', `${xPct}%`);
  r.setAttribute('y', '0');
  r.setAttribute('width', `${Math.max(0, widthPct)}%`);
  r.setAttribute('height', '10');
  r.setAttribute('fill', `var(${colorVar})`);
  const title = document.createElementNS(ns, 'title');
  title.textContent = label;
  r.appendChild(title);
  return r;
}

/** Builds the Cache Efficiency & Savings card with proportional SVG distribution bar. */
export function buildFinOpsCacheCard(cacheSummary, modelBreakdown) {
  const head = h('div', { className: 'mx-tool-head' },
    h('h3', { className: 'mx-sec-title' }, 'Prompt Cache Efficiency'),
    h('span', { className: 'mx-tag' }, cacheSummary ? fmtPct(cacheSummary.cacheHitRatio) : '0.0%'),
  );
  if (!cacheSummary || (cacheSummary.totalInputTokens === 0 && cacheSummary.totalCachedReadTokens === 0 && cacheSummary.totalCachedWriteTokens === 0)) {
    return h('section', { className: 'mx-tool-card' }, head, mxEmptyState({ title: 'No cache telemetry yet', description: 'Prompt cache hits and savings appear here once models report cached tokens.' }));
  }

  const cRead = Number(cacheSummary.totalCachedReadTokens || 0);
  const cWrite = Number(cacheSummary.totalCachedWriteTokens || 0);
  const uncached = Number(cacheSummary.uncachedInputTokens || 0);
  const total = Math.max(1, cRead + cWrite + uncached);
  const pRead = (cRead / total) * 100;
  const pWrite = (cWrite / total) * 100;
  const pUncached = Math.max(0, 100 - pRead - pWrite);

  const ns = 'http://www.w3.org/2000/svg';
  const bar = document.createElementNS(ns, 'svg');
  bar.setAttribute('class', 'mx-cache-bar-svg');
  bar.setAttribute('viewBox', '0 0 100 10');
  bar.setAttribute('preserveAspectRatio', 'none');
  bar.setAttribute('role', 'img');
  bar.setAttribute('aria-label', 'Input token cache distribution');
  bar.appendChild(svgSeg(pRead, 0, '--mx-ok', `Cached Read: ${cRead.toLocaleString()} (${pRead.toFixed(1)}%)`));
  bar.appendChild(svgSeg(pWrite, pRead, '--mx-chart-5', `Cached Write: ${cWrite.toLocaleString()} (${pWrite.toFixed(1)}%)`));
  bar.appendChild(svgSeg(pUncached, pRead + pWrite, '--mx-chart-1', `Uncached Input: ${uncached.toLocaleString()} (${pUncached.toFixed(1)}%)`));

  const kpis = h('div', { className: 'mx-cache-kpis' },
    h('div', { className: 'mx-cache-kpi' },
      h('span', { className: 'mx-small' }, 'Cache Hit Ratio'),
      h('strong', { className: 'mx-mono mx-tabular' }, fmtPct(cacheSummary.cacheHitRatio)),
    ),
    h('div', { className: 'mx-cache-kpi' },
      h('span', { className: 'mx-small' }, 'Estimated Savings'),
      h('strong', { className: 'mx-mono mx-tabular mx-cache-ok' }, fmtUsd(cacheSummary.estimatedSavingsUsd)),
    ),
    h('div', { className: 'mx-cache-kpi' },
      h('span', { className: 'mx-small' }, 'Cached Read / Write'),
      h('strong', { className: 'mx-mono mx-tabular' }, `${cRead.toLocaleString()} / ${cWrite.toLocaleString()}`),
    ),
    h('div', { className: 'mx-cache-kpi' },
      h('span', { className: 'mx-small' }, 'Uncached Input'),
      h('strong', { className: 'mx-mono mx-tabular' }, uncached.toLocaleString()),
    ),
  );

  const legend = h('div', { className: 'mx-chart-legend' },
    h('span', { className: 'mx-legend-item' }, h('span', { className: 'mx-legend-dot', dataset: { tone: 'ok' } }), 'Cached Read'),
    h('span', { className: 'mx-legend-item' }, h('span', { className: 'mx-legend-dot', dataset: { tone: 'c5' } }), 'Cached Write'),
    h('span', { className: 'mx-legend-item' }, h('span', { className: 'mx-legend-dot', dataset: { tone: 'c1' } }), 'Uncached Input'),
  );

  const cachedModels = (Array.isArray(modelBreakdown) ? modelBreakdown : [])
    .filter((m) => Number(m.cacheHitRatio || 0) > 0 || Number(m.estimatedCacheSavingsUsd || 0) > 0)
    .sort((a, b) => Number(b.estimatedCacheSavingsUsd || 0) - Number(a.estimatedCacheSavingsUsd || 0))
    .slice(0, 5);

  const topList = cachedModels.length
    ? h('div', { className: 'mx-cache-models' }, cachedModels.map((m) => h('div', { className: 'mx-cache-model-row' },
      mxProviderChip(m.provider, { showGateway: false, modelLabel: m.modelId }),
      h('span', { className: 'mx-mono mx-tabular mx-small' }, `${fmtPct(m.cacheHitRatio)} hit`),
      h('span', { className: 'mx-mono mx-tabular mx-small mx-cache-ok' }, fmtSavings(m.estimatedCacheSavingsUsd)),
    )))
    : null;

  return h('section', { className: 'mx-tool-card' }, head, kpis, bar, legend, topList);
}
