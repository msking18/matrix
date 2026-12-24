/** @fileoverview FinOps breakdown table builders for Provider, Model, Project, Impromptu & Feature Epics. */
import { h } from './dom.js';
import { mxButton, mxEmptyState, mxProviderChip } from './mx-primitives.js';

const fmtUsd = (n) => `$${Number(n || 0).toFixed(4)}`;
const isLegacyRow = (r) => (
  Number(r?.inputTokens || 0) + Number(r?.outputTokens || 0)
  + Number(r?.cachedReadTokens || 0) + Number(r?.reasoningTokens || 0) === 0
  && Number(r?.totalTokens || 0) > 0
);
const inTotal = (r) => Number(r?.inputTokens || 0) + Number(r?.cachedReadTokens || 0);
const outTotal = (r) => Number(r?.outputTokens || 0) + Number(r?.reasoningTokens || 0);
const provBadge = (p) => (p ? mxProviderChip(p, { showGateway: false }) : h('span', { className: 'mx-mono' }, '-'));

/** Formats an Input or Output token + cost table cell, returning `'—'` for legacy backfilled rows. */
export function fmtInOutCell(tokens, subCount, subLabel, costUsd, isLegacy) {
  if (isLegacy) return '—';
  const base = `${Number(tokens || 0).toLocaleString()} (${fmtUsd(costUsd)})`;
  return Number(subCount || 0) > 0 && subLabel
    ? `${base} (${Number(subCount).toLocaleString()} ${subLabel})`
    : base;
}

/** Builds a scrollable data table card supporting string or DOM Node cell values. */
export function buildTableCard(title, badgeText, emptyText, headers, rows) {
  const head = h('div', { className: 'mx-tool-head' },
    h('h3', { className: 'mx-sec-title' }, title),
    h('span', { className: 'mx-tag' }, badgeText),
  );
  if (!rows?.length) {
    return h('section', { className: 'mx-tool-card' }, head, mxEmptyState({ title: 'No data yet', description: emptyText }));
  }

  const tbody = h('tbody', null, rows.map((cols) => h('tr', null, cols.map((val) => {
    const isDom = (typeof Node !== 'undefined' && val instanceof Node) || (typeof val === 'object' && val !== null && typeof val.tagName === 'string');
    if (isDom) {
      if (val.nodeName === 'TD' || val.tagName === 'TD') return val;
      return h('td', { className: 'mx-mono mx-tabular' }, val);
    }
    return h('td', { className: 'mx-mono mx-tabular' }, String(val ?? ''));
  }))));

  return h('section', { className: 'mx-tool-card' },
    head,
    h('div', { className: 'mx-table-scroll' },
      h('table', { className: 'mx-table' },
        h('thead', null, h('tr', null, headers.map((hdr) => h('th', null, hdr)))),
        tbody,
      ),
    ),
  );
}

/** Builds the Usage & Spend by Provider breakdown table card. */
export function buildProviderUsageCard(providerBreakdown) {
  const list = Array.isArray(providerBreakdown) ? providerBreakdown : [];
  return buildTableCard(
    'Usage & Spend by Provider',
    `${list.length} providers`,
    'No provider usage recorded in this window.',
    ['Provider', 'Turns', 'Input (Cost)', 'Output (Cost)', 'Total Tokens', 'Today Spend', 'Window Spend'],
    list.map((r) => {
      const leg = isLegacyRow(r);
      return [
        provBadge(r.provider),
        Number(r.turns || 0).toLocaleString(),
        fmtInOutCell(inTotal(r), r.cachedReadTokens, 'cached', r.inputCostUsd, leg),
        fmtInOutCell(outTotal(r), r.reasoningTokens, 'rsn', r.outputCostUsd, leg),
        Number(r.totalTokens || 0).toLocaleString(),
        fmtUsd(r.dailySpendUsd),
        fmtUsd(r.totalSpendUsd),
      ];
    }),
  );
}

/** Builds the Usage & Spend by Model breakdown table card. */
export function buildModelUsageCard(modelBreakdown, _providerBadgeMap, onEditRate) {
  const list = Array.isArray(modelBreakdown) ? modelBreakdown : [];
  const headers = ['Model', 'Provider', 'Turns', 'Input (Cost)', 'Output (Cost)', 'Cache Hit', 'Avg Latency', 'Total Tokens', 'Total Spend', ...(onEditRate ? ['Rate'] : [])];
  return buildTableCard(
    'Usage & Spend by Model',
    `${list.length} models`,
    'No model usage recorded in this window.',
    headers,
    list.map((r) => {
      const leg = isLegacyRow(r);
      const hitStr = r.cacheHitRatio != null ? `${(Number(r.cacheHitRatio) * 100).toFixed(1)}%` : '—';
      const latStr = Number(r.avgLatencyMs || 0) > 0 ? `${Math.round(r.avgLatencyMs)}ms` : '—';
      const cols = [
        r.modelId || '-',
        provBadge(r.provider),
        Number(r.turns || 0).toLocaleString(),
        fmtInOutCell(inTotal(r), r.cachedReadTokens, 'cached', r.inputCostUsd, leg),
        fmtInOutCell(outTotal(r), r.reasoningTokens, 'rsn', r.outputCostUsd, leg),
        hitStr,
        latStr,
        Number(r.totalTokens || 0).toLocaleString(),
        fmtUsd(r.totalSpendUsd),
      ];
      if (onEditRate) {
        cols.push(mxButton({ label: 'Edit Rate', variant: 'ghost', size: 'sm', onClick: () => onEditRate(r) }));
      }
      return cols;
    }),
  );
}

/** Builds the Usage & Spend by Project breakdown table card. */
export function buildProjectUsageCard(projectBreakdown) {
  const list = Array.isArray(projectBreakdown) ? projectBreakdown : [];
  return buildTableCard(
    'Usage & Spend by Project',
    `${list.length} projects`,
    'No project-attributed usage recorded in this window.',
    ['Project', 'Turns', 'Input (Cost)', 'Output (Cost)', 'Total Tokens', 'Total Spend', 'Dead-End'],
    list.map((r) => {
      const leg = isLegacyRow(r);
      return [
        r.projectName || r.projectId || r.workspaceDir || 'Default',
        Number(r.turns || 0).toLocaleString(),
        fmtInOutCell(inTotal(r), r.cachedReadTokens, 'cached', r.inputCostUsd, leg),
        fmtInOutCell(outTotal(r), r.reasoningTokens, 'rsn', r.outputCostUsd, leg),
        Number(r.totalTokens || 0).toLocaleString(),
        fmtUsd(r.totalSpendUsd),
        fmtUsd(r.deadEndUsd),
      ];
    }),
  );
}

/** Builds the Impromptu Usage by Chat & Model breakdown table card. */
export function buildImpromptuUsageCard(impromptuBreakdown, totals) {
  const list = Array.isArray(impromptuBreakdown) ? impromptuBreakdown : [];
  const badge = `${list.length} chats · ${fmtUsd(totals?.impromptuSpendUsd)}`;
  return buildTableCard(
    'Quick Chat Usage by Chat & Model',
    badge,
    'No quick chat usage recorded in this window.',
    ['Chat', 'Provider', 'Model', 'Turns', 'Input (Cost)', 'Output (Cost)', 'Total Tokens', 'Spend'],
    list.map((r) => {
      const leg = isLegacyRow(r);
      return [
        r.conversationTitle || r.conversationId || 'Untitled',
        provBadge(r.provider),
        r.modelId || '-',
        Number(r.turns || 0).toLocaleString(),
        fmtInOutCell(inTotal(r), r.cachedReadTokens, 'cached', r.inputCostUsd, leg),
        fmtInOutCell(outTotal(r), r.reasoningTokens, 'rsn', r.outputCostUsd, leg),
        Number(r.totalTokens || 0).toLocaleString(),
        fmtUsd(r.totalSpendUsd),
      ];
    }),
  );
}

/** Exports the active FinOps dashboard payload as a CSV download. */
export function exportFinOpsCsv(finops, timeframe) {
  if (!finops) return;
  const t = finops.totals || {};
  const lines = ['Section,Name,MetricA,MetricB,MetricC', `Totals,${timeframe},${Number(t.dailySpendUsd || 0)},${Number(t.monthlySpendUsd || 0)},${Number(t.deadEndWasteUsd || 0)}`];
  for (const c of finops.keyQuotas || finops.keyCards || []) { const k = c.key || c; lines.push(`KeyQuota,${k.label || k.id},${k.provider},${Number(c.dailySpendUsd || 0)},${Number(c.monthlySpendUsd || 0)}`); }
  for (const r of finops.roiLeaderboard || finops.efficiencyScatter || []) lines.push(`ROI,${r.modelId},${r.survivingLines}/${r.totalGeneratedLines ?? r.totalLines ?? 0},${Number(r.survivalRate || 0)},${Number(r.totalSpendUsd ?? r.costUsd ?? 0)}`);
  for (const c of finops.spendByConversation || []) lines.push(`Conversation,${c.title || c.conversationNodeId},${Number(c.spendUsd || 0)},${Number(c.totalTokens || 0)},${Number(c.deadEndUsd || 0)}`);
  for (const p of finops.providerBreakdown || []) lines.push(`Provider,${p.provider},${Number(p.turns || 0)},${Number(p.totalTokens || 0)},${Number(p.totalSpendUsd || 0)}`);
  for (const m of finops.modelBreakdown || []) lines.push(`Model,${m.modelId},${m.provider},${Number(m.totalTokens || 0)},${Number(m.totalSpendUsd || 0)}`);
  for (const pr of finops.projectBreakdown || []) lines.push(`Project,${pr.projectName || pr.projectId},${Number(pr.turns || 0)},${Number(pr.totalTokens || 0)},${Number(pr.totalSpendUsd || 0)}`);
  for (const im of finops.impromptuBreakdown || []) lines.push(`Quick Chat,${im.conversationTitle || im.conversationId},${im.modelId},${Number(im.totalTokens || 0)},${Number(im.totalSpendUsd || 0)}`);
  const url = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' }));
  const a = h('a', { href: url, download: `matrix-finops-${new Date().toISOString().slice(0, 10)}.csv` });
  document.body.append(a); a.click(); a.remove(); URL.revokeObjectURL(url);
}
