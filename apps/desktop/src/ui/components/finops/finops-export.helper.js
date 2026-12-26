/**
 * @fileoverview Structured FinOps multi-sheet Excel (.xlsx) and JSON export builders.
 */
import { h } from '../core/dom.js';
import { buildXlsxBytes } from '../core/xlsx-writer.helper.js';

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const optNum = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

function mergeSpendTrend(finops) {
  const byLabel = new Map();
  for (const s of finops.spendSeries || []) {
    const label = s.label || s.date || s.bucket || '';
    if (!label) continue;
    byLabel.set(label, { label, spendUsd: num(s.spendUsd), inputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 0, reasoningTokens: 0 });
  }
  for (const b of finops.tokenStackSeries || []) {
    const label = b.label || '';
    if (!label) continue;
    const prev = byLabel.get(label) || { label, spendUsd: 0, inputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 0, reasoningTokens: 0 };
    prev.inputTokens = num(b.inputTokens);
    prev.cachedReadTokens = num(b.cachedReadTokens);
    prev.cachedWriteTokens = num(b.cachedWriteTokens);
    prev.outputTokens = num(b.outputTokens);
    prev.reasoningTokens = num(b.reasoningTokens);
    byLabel.set(label, prev);
  }
  return Array.from(byLabel.values());
}

/** Builds structured worksheet definitions for the FinOps Excel workbook export. */
export function buildFinOpsWorkbookSheets(finops, timeframe = 'all', scope = 'workspace') {
  const t = finops?.totals || {};
  const tb = finops?.tokenBreakdown || {};
  const cs = finops?.cacheSummary || {};
  const exportedAt = new Date().toISOString();

  const summaryRows = [
    ['Exported At (UTC)', exportedAt],
    ['Scope', scope || finops?.scope || 'workspace'],
    ['Timeframe', timeframe || finops?.timeframe || 'all'],
    ['Date Day', finops?.dateDay || ''],
    ['Date Month', finops?.dateMonth || ''],
    ['Daily Spend (USD)', { v: num(t.dailySpendUsd), t: 'usd' }],
    ['Monthly Spend (USD)', { v: num(t.monthlySpendUsd), t: 'usd' }],
    ['Dead-End Waste (USD)', { v: num(t.deadEndWasteUsd), t: 'usd' }],
    ['Input Cost (USD)', { v: num(t.inputCostUsd), t: 'usd' }],
    ['Output Cost (USD)', { v: num(t.outputCostUsd), t: 'usd' }],
    ['Uncached Input Tokens', { v: num(cs.uncachedInputTokens ?? tb.inputTokens), t: 'int' }],
    ['Cached Read Tokens', { v: num(cs.totalCachedReadTokens ?? tb.cachedReadTokens), t: 'int' }],
    ['Cached Write Tokens', { v: num(cs.totalCachedWriteTokens ?? tb.cachedWriteTokens), t: 'int' }],
    ['Output Tokens', { v: num(tb.outputTokens), t: 'int' }],
    ['Reasoning Tokens', { v: num(tb.reasoningTokens), t: 'int' }],
    ['Cache Hit Ratio', { v: num(cs.cacheHitRatio ?? t.cacheHitEfficiency), t: 'pct' }],
    ['Est. Cache Savings (USD)', { v: num(cs.estimatedSavingsUsd), t: 'usd' }],
  ];

  const sheets = [
    {
      name: 'Summary',
      columns: [{ label: 'Metric', type: 'text' }, { label: 'Value', type: 'text' }],
      rows: summaryRows,
    },
    {
      name: 'By Model',
      columns: [
        { label: 'Model', type: 'text' }, { label: 'Provider', type: 'text' }, { label: 'Turns', type: 'int' },
        { label: 'Input Tokens', type: 'int' }, { label: 'Cached Read', type: 'int' }, { label: 'Cached Write', type: 'int' },
        { label: 'Output Tokens', type: 'int' }, { label: 'Reasoning Tokens', type: 'int' }, { label: 'Total Tokens', type: 'int' },
        { label: 'Input Cost', type: 'usd' }, { label: 'Output Cost', type: 'usd' }, { label: 'Total Spend', type: 'usd' },
        { label: 'Cache Hit', type: 'pct' }, { label: 'Est. Cache Savings', type: 'usd' }, { label: 'Avg Latency', type: 'ms' },
        { label: 'Dead-End Spend', type: 'usd' },
      ],
      rows: (finops?.modelBreakdown || []).map((m) => [
        m.modelId || '-', m.provider || '-', num(m.turns),
        num(m.inputTokens), num(m.cachedReadTokens), num(m.cachedWriteTokens),
        num(m.outputTokens), num(m.reasoningTokens), num(m.totalTokens),
        num(m.inputCostUsd), num(m.outputCostUsd), num(m.totalSpendUsd),
        num(m.cacheHitRatio), num(m.estimatedCacheSavingsUsd), num(m.avgLatencyMs),
        num(m.deadEndSpendUsd),
      ]),
    },
    {
      name: 'API Keys',
      columns: [
        { label: 'Key', type: 'text' }, { label: 'Provider', type: 'text' }, { label: 'Status', type: 'text' },
        { label: 'Daily Spend', type: 'usd' }, { label: 'Monthly Spend', type: 'usd' },
        { label: 'Daily Budget', type: 'usd' }, { label: 'Monthly Budget', type: 'usd' },
        { label: 'Remote Limit', type: 'usd' }, { label: 'Remote Remaining', type: 'usd' },
        { label: 'Free Tier', type: 'text' },
      ],
      rows: (finops?.keyQuotas || finops?.keyCards || []).map((c) => {
        const k = c.key || c;
        return [
          k.label || k.id || '-', k.provider || '-', k.status || '-',
          num(c.dailySpendUsd), num(c.monthlySpendUsd),
          optNum(k.dailyBudgetUsd), optNum(k.monthlyBudgetUsd),
          optNum(k.remoteCreditLimitUsd), optNum(k.remoteCreditRemainingUsd),
          k.isFreeTier ? 'Yes' : 'No',
        ];
      }),
    },
    {
      name: 'Spend Trend',
      columns: [
        { label: 'Period', type: 'text' }, { label: 'Spend', type: 'usd' },
        { label: 'Input Tokens', type: 'int' }, { label: 'Cached Read', type: 'int' },
        { label: 'Cached Write', type: 'int' }, { label: 'Output Tokens', type: 'int' },
        { label: 'Reasoning Tokens', type: 'int' },
      ],
      rows: mergeSpendTrend(finops || {}).map((r) => [
        r.label, r.spendUsd, r.inputTokens, r.cachedReadTokens, r.cachedWriteTokens, r.outputTokens, r.reasoningTokens,
      ]),
    },
    {
      name: 'Code ROI',
      columns: [
        { label: 'Model', type: 'text' }, { label: 'Surviving Lines', type: 'int' },
        { label: 'Total Generated Lines', type: 'int' }, { label: 'Survival Rate', type: 'pct' },
        { label: 'Total Spend', type: 'usd' },
      ],
      rows: (finops?.roiLeaderboard || finops?.efficiencyScatter || []).map((r) => [
        r.modelId || '-', num(r.survivingLines), num(r.totalGeneratedLines ?? r.totalLines),
        num(r.survivalRate), num(r.totalSpendUsd ?? r.costUsd),
      ]),
    },
  ];

  if (finops?.projectBreakdown?.length) {
    sheets.push({
      name: 'By Project',
      columns: [
        { label: 'Project', type: 'text' }, { label: 'Turns', type: 'int' },
        { label: 'Input Tokens', type: 'int' }, { label: 'Cached Read', type: 'int' },
        { label: 'Output Tokens', type: 'int' }, { label: 'Reasoning Tokens', type: 'int' },
        { label: 'Total Tokens', type: 'int' }, { label: 'Input Cost', type: 'usd' },
        { label: 'Output Cost', type: 'usd' }, { label: 'Dead-End Spend', type: 'usd' },
        { label: 'Total Spend', type: 'usd' },
      ],
      rows: finops.projectBreakdown.map((p) => [
        p.projectName || p.projectId || '-', num(p.turns),
        num(p.inputTokens), num(p.cachedReadTokens), num(p.outputTokens), num(p.reasoningTokens),
        num(p.totalTokens), num(p.inputCostUsd), num(p.outputCostUsd), num(p.deadEndUsd), num(p.totalSpendUsd),
      ]),
    });
  }
  if (finops?.spendByConversation?.length) {
    sheets.push({
      name: 'By Conversation',
      columns: [
        { label: 'Conversation', type: 'text' }, { label: 'Input Tokens', type: 'int' },
        { label: 'Output Tokens', type: 'int' }, { label: 'Total Tokens', type: 'int' },
        { label: 'Input Cost', type: 'usd' }, { label: 'Output Cost', type: 'usd' },
        { label: 'Dead-End Spend', type: 'usd' }, { label: 'Total Spend', type: 'usd' },
      ],
      rows: finops.spendByConversation.map((c) => [
        c.title || c.conversationNodeId || '-', num(c.inputTokens), num(c.outputTokens),
        num(c.totalTokens), num(c.inputCostUsd), num(c.outputCostUsd), num(c.deadEndUsd), num(c.spendUsd),
      ]),
    });
  }
  if (finops?.quickChatBreakdown?.length) {
    sheets.push({
      name: 'Quick Chats',
      columns: [
        { label: 'Chat', type: 'text' }, { label: 'Provider', type: 'text' }, { label: 'Model', type: 'text' },
        { label: 'Turns', type: 'int' }, { label: 'Input Tokens', type: 'int' },
        { label: 'Cached Read', type: 'int' }, { label: 'Output Tokens', type: 'int' },
        { label: 'Reasoning Tokens', type: 'int' }, { label: 'Total Tokens', type: 'int' },
        { label: 'Input Cost', type: 'usd' }, { label: 'Output Cost', type: 'usd' },
        { label: 'Total Spend', type: 'usd' },
      ],
      rows: finops.quickChatBreakdown.map((im) => [
        im.conversationTitle || im.conversationId || 'Untitled', im.provider || '-', im.modelId || '-',
        num(im.turns), num(im.inputTokens), num(im.cachedReadTokens), num(im.outputTokens),
        num(im.reasoningTokens), num(im.totalTokens), num(im.inputCostUsd), num(im.outputCostUsd),
        num(im.totalSpendUsd),
      ]),
    });
  }
  return sheets;
}

/** Builds a clean structured JSON payload matching the multi-sheet workbook export. */
export function buildFinOpsJsonPayload(finops, timeframe = 'all', scope = 'workspace') {
  return {
    exportedAt: new Date().toISOString(),
    scope: scope || finops?.scope || 'workspace',
    timeframe: timeframe || finops?.timeframe || 'all',
    dateDay: finops?.dateDay || '',
    dateMonth: finops?.dateMonth || '',
    totals: finops?.totals || {},
    cacheSummary: finops?.cacheSummary || {},
    tokenBreakdown: finops?.tokenBreakdown || {},
    byModel: finops?.modelBreakdown || [],
    apiKeys: finops?.keyQuotas || finops?.keyCards || [],
    spendTrend: mergeSpendTrend(finops || {}),
    codeRoi: finops?.roiLeaderboard || finops?.efficiencyScatter || [],
    byProject: finops?.projectBreakdown || [],
    byConversation: finops?.spendByConversation || [],
    quickChats: finops?.quickChatBreakdown || [],
  };
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: filename });
  document.body.append(a); a.click(); a.remove(); URL.revokeObjectURL(url);
}

const makeFilename = (scope, timeframe, ext) =>
  `matrix-finops-${String(scope || 'workspace').replace(/[^a-z0-9_-]/gi, '')}-${String(timeframe || 'all').replace(/[^a-z0-9_-]/gi, '')}-${new Date().toISOString().slice(0, 10)}.${ext}`;

/** Downloads the active FinOps dashboard payload as a multi-sheet Excel `.xlsx` workbook. */
export function exportFinOpsXlsx(finops, timeframe, scope) {
  if (!finops) return;
  const bytes = buildXlsxBytes(buildFinOpsWorkbookSheets(finops, timeframe, scope));
  triggerDownload(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), makeFilename(scope, timeframe, 'xlsx'));
}

/** Downloads the active FinOps dashboard payload as structured JSON. */
export function exportFinOpsJson(finops, timeframe, scope) {
  if (!finops) return;
  const payload = JSON.stringify(buildFinOpsJsonPayload(finops, timeframe, scope), null, 2);
  triggerDownload(new Blob([payload], { type: 'application/json;charset=utf-8' }), makeFilename(scope, timeframe, 'json'));
}
