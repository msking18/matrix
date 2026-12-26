/** @fileoverview Perspective 3: Usage, Survival ROI, FinOps Quota Center & Hardware Governor. */
import { h } from '../components/core/dom.js';
import { mxButton, mxEmptyState, mxProviderChip, mxSegmented, mxStatus, mxSurvivalBar } from '../components/core/mx-primitives.js';
import { buildSpendVelocityChart } from '../components/finops/finops-charts.js';
import { buildModelInsightsChart, buildTokenStackChart } from '../components/finops/finops-analytics-charts.js';
import { buildFinOpsCacheCard } from '../components/finops/finops-cache-card.js';
import { buildQuickChatUsageCard, buildModelUsageCard, buildProjectUsageCard, buildProviderUsageCard, buildTableCard, fmtInOutCell } from '../components/finops/finops-tables.js';
import { exportFinOpsJson, exportFinOpsXlsx } from '../components/finops/finops-export.helper.js';
import { openEditKeyPolicyModal } from '../components/vault/vault-key-edit-modal.js';
import { openEditModelRateModal } from '../components/finops/finops-rate-modal.js';

const TIMEFRAMES = [['live', '24h'], ['today', 'Today'], ['7d', '7D'], ['30d', '30D'], ['all', 'All']];
const fmtUsd = (n) => `$${Number(n || 0).toFixed(4)}`;
const fmtPct = (n) => `${Number(n || 0).toFixed(1)}%`;

function makeMeter(pct, withTicks = false) {
  const clamped = Math.max(0, Math.min(100, Number(pct || 0)));
  const tone = clamped >= 100 ? 'danger' : clamped >= 80 ? 'warn' : undefined;
  return h('div', { className: `mx-meter${withTicks ? ' mx-meter-ticks' : ''}` },
    h('div', { className: 'mx-meter-fill', dataset: tone ? { tone } : null, vars: { 'mx-pct': `${clamped}%` } }),
    withTicks ? [
      h('div', { className: 'mx-meter-tick-80', title: '80% Soft Throttle' }),
      h('div', { className: 'mx-meter-tick-95', title: '95% Hard Governor' }),
    ] : null,
  );
}

function buildHardwareGrid(hw, onUnload) {
  const [cpuPct, ramPct, gpus, locals] = [Number(hw?.cpuUtilizationPct || 0), Number(hw?.ramUtilizationPct || 0), hw?.gpus || [], hw?.activeLocalModels || []];
  const hostCard = h('section', { className: 'mx-tool-card' },
    h('div', { className: 'mx-tool-head' },
      h('h3', { className: 'mx-sec-title' }, 'Host Hardware Governor'),
      h('span', { className: 'mx-tag' }, hw?.sampledAt ? new Date(hw.sampledAt).toLocaleTimeString() : 'Live'),
    ),
    h('div', { className: 'mx-field-label mx-mono mx-tabular' }, `CPU Utilization: ${fmtPct(cpuPct)}`),
    makeMeter(cpuPct, true),
    h('div', { className: 'mx-field-label mx-mono mx-tabular' }, `System RAM: ${Math.round(hw?.ramUsedMb || 0)} / ${Math.round(hw?.ramTotalMb || 0)} MB (${fmtPct(ramPct)})`),
    makeMeter(ramPct, true),
    !gpus.length ? h('span', { className: 'mx-tag' }, 'No discrete GPU detected') : gpus.map((g) => [
      h('div', { className: 'mx-field-label mx-mono mx-tabular' }, `${g.name}: ${Math.round(g.vramUsedMb)} / ${Math.round(g.vramTotalMb)} MB VRAM (${fmtPct(g.vramUtilizationPct)}) · GPU ${fmtPct(g.utilizationPct)}${g.temperatureCelsius != null ? ` · ${g.temperatureCelsius}°C` : ''}`),
      makeMeter(g.vramUtilizationPct, true),
    ]),
  );

  const modelsCard = h('section', { className: 'mx-tool-card' },
    h('div', { className: 'mx-tool-head' },
      h('h3', { className: 'mx-sec-title' }, 'Active Local Models in VRAM'),
      h('span', { className: 'mx-tag' }, `${locals.length} loaded`),
    ),
    locals.length ? locals.map((m) => {
      const spillPct = m.offloadToCpuPct ?? Math.max(0, Math.round((1 - (m.gpuResidencyRatio ?? 1)) * 100));
      const unloadBtn = mxButton({ label: 'Unload VRAM', variant: 'danger', size: 'sm', onClick: () => { void onUnload(m.modelId, unloadBtn); } });
      return h('div', { className: 'mx-list-row' },
        h('div', { className: 'mx-tool-meta' },
          mxProviderChip(m.runtime || 'ollama', { showGateway: false }),
          h('span', { className: 'mx-mono' }, m.modelId),
          h('span', { className: 'mx-meta-line mx-tabular' }, `${Math.round(m.vramSizeMb)} MB VRAM`),
          (m.cpuSpillDetected || spillPct > 0) ? h('span', { className: 'mx-tag', dataset: { tone: 'danger' } }, `CPU Spill ${spillPct}%`) : null,
        ),
        unloadBtn,
      );
    }) : mxEmptyState({ title: 'No local models loaded', description: 'Models loaded via Ollama or local runtimes appear here.' }),
  );
  return h('div', { className: 'mx-usage-grid' }, hostCard, modelsCard);
}

function buildQuotaCard(item, onEdit) {
  const [k, q] = [item.key || item, item.quota || {}];
  const isRemoved = Boolean(item.isHistoricalOnly);
  const maxPct = Number(q.maxUtilizationPct || 0) * 100;
  const st = isRemoved
    ? mxStatus('stopped', { text: 'REMOVED' })
    : k.status === 'REVOKED'
      ? mxStatus('stopped', { text: 'REVOKED' })
      : q.hardLimitReached || maxPct >= 100 ? mxStatus('failed', { text: 'HARD STOP' })
        : q.softAlertTriggered || maxPct >= 80 ? mxStatus('needs-you', { text: `WARN ${Math.round(maxPct)}%` })
          : mxStatus(k.status === 'ACTIVE' ? 'done' : 'paused', { text: k.status || 'ACTIVE' });
  const [dPct, mPct] = k.isFreeTier ? [0, 0] : [k.dailyBudgetUsd ? (Number(item.dailySpendUsd || 0) / k.dailyBudgetUsd) * 100 : 0, k.monthlyBudgetUsd ? (Number(item.monthlySpendUsd || 0) / k.monthlyBudgetUsd) * 100 : 0];
  const [dCap, mCap] = k.isFreeTier ? ['Free ($0)', 'Free ($0)'] : [k.dailyBudgetUsd ? fmtUsd(k.dailyBudgetUsd) : '∞', k.monthlyBudgetUsd ? fmtUsd(k.monthlyBudgetUsd) : '∞'];
  const runway = isRemoved
    ? 'Historical'
    : k.isFreeTier ? '∞ (Free Tier)' : q.projectedRunwayDays != null ? `${Number(q.projectedRunwayDays).toFixed(1)}d` : Number(item.dailySpendUsd || 0) > 0 && k.monthlyBudgetUsd ? `${Math.max(0, (k.monthlyBudgetUsd - Number(item.monthlySpendUsd || 0)) / Number(item.dailySpendUsd)).toFixed(1)}d` : '∞ (Idle)';
  const dSplit = item.dailyInputCostUsd != null || item.dailyOutputCostUsd != null ? ` (In ${fmtUsd(item.dailyInputCostUsd)} / Out ${fmtUsd(item.dailyOutputCostUsd)})` : '';
  const mSplit = item.monthlyInputCostUsd != null || item.monthlyOutputCostUsd != null ? ` (In ${fmtUsd(item.monthlyInputCostUsd)} / Out ${fmtUsd(item.monthlyOutputCostUsd)})` : '';

  return h('section', { className: 'mx-quota-card' },
    h('div', { className: 'mx-tool-head' },
      h('div', { className: 'mx-tool-meta' },
        mxProviderChip(k.provider, { showGateway: false, modelLabel: k.label || k.provider }),
        h('span', { className: 'mx-meta-line' }, k.keyHint),
        k.isFreeTier ? h('span', { className: 'mx-tag', dataset: { tone: 'ok' } }, 'FREE TIER') : null,
      ),
      h('div', { className: 'mx-tool-actions' },
        onEdit && !isRemoved ? mxButton({ label: 'Edit caps', variant: 'ghost', size: 'sm', onClick: () => onEdit(k) }) : null,
        st,
      ),
    ),
    h('div', { className: 'mx-meta-line mx-tabular' }, `Daily: ${fmtUsd(item.dailySpendUsd)}${dSplit} / ${dCap}`),
    makeMeter(dPct),
    h('div', { className: 'mx-meta-line mx-tabular' }, `Monthly: ${fmtUsd(item.monthlySpendUsd)}${mSplit} / ${mCap}`),
    makeMeter(mPct),
    h('div', { className: 'mx-meta-line' }, `Tokens: Daily ${Number(item.dailyTokens || 0).toLocaleString()} · Monthly ${Number(item.monthlyTokens || 0).toLocaleString()} · Runway: ${runway}`),
  );
}

/** Mounts the Usage, Code Survival ROI, FinOps Quotas & Hardware Governor view. */
export async function mountFinOpsHardwareView(container, ctx) {
  const hasWs = Boolean(ctx?.state?.workspaceDir);
  let activeTf = 'live', activeScope = hasWs ? (ctx?.state?.finopsScope === 'all' ? 'all' : 'workspace') : 'all';
  let pollTimer = null, hwTimer = null, hwInFlight = false, finopsSeq = 0, finopsAbort = null, lastFinopsSig = '', lastHwSig = '';
  const finopsCache = new Map();

  const [roiSlot, chartSlot, quotaSlot, tablesSlot, hwSlot] = [h('div'), h('div'), h('div'), h('div', { className: 'mx-tools-pane' }), h('div')];
  const syncPoll = () => {
    if (pollTimer) clearInterval(pollTimer);
    const ms = activeTf === 'live' ? 1500 : Math.max(2000, Number(ctx?.state?.settings?.telemetryPollIntervalMs ?? 10000));
    pollTimer = setInterval(() => {
      if (!container.isConnected) { clearInterval(pollTimer); pollTimer = null; return; }
      if (typeof document !== 'undefined' && document.hidden) return;
      void fetchFinOps(true);
    }, ms);
  };

  const header = h('header', { className: 'mx-view-header' },
    h('div', { className: 'mx-view-head-left' },
      h('h1', { className: 'mx-title' }, 'Usage'),
      h('div', { className: 'mx-small' }, 'Code survival ROI, provider unit economics, key caps & local hardware governor.'),
    ),
    h('div', { className: 'mx-view-head-right' },
      hasWs ? mxSegmented({
        ariaLabel: 'Usage scope', value: activeScope,
        items: [['workspace', 'This workspace'], ['all', 'All projects']],
        onChange: (id) => { activeScope = id; if (ctx?.state) ctx.state.finopsScope = id; void fetchFinOps(false, true); },
      }) : null,
      mxSegmented({
        ariaLabel: 'Timeframe', value: activeTf, items: TIMEFRAMES,
        onChange: (id) => { activeTf = id; syncPoll(); void fetchFinOps(false, true); },
      }),
      mxButton({ label: 'Export Excel', size: 'sm', onClick: () => exportFinOpsXlsx(ctx?.state?.finops, activeTf, activeScope) }),
      mxButton({ label: 'Export JSON', size: 'sm', onClick: () => exportFinOpsJson(ctx?.state?.finops, activeTf, activeScope) }),
      mxButton({ label: 'Governor rules', iconName: 'settings', size: 'sm', onClick: () => { void ctx.openSettingsDrawer?.(); } }),
      mxButton({ label: 'Refresh', iconName: 'refresh', variant: 'primary', size: 'sm', onClick: () => { void fetchFinOps(false, false); void fetchHw(false); } }),
    ),
  );

  container.replaceChildren(h('div', { className: 'mx-usage-view' }, header, roiSlot, chartSlot, quotaSlot, tablesSlot, hwSlot));

  const handleUnload = async (modelId, btn) => {
    btn.disabled = true;
    try { const res = await ctx.invokeIpc('hardware:unloadLocalModel', { modelId }); ctx.showToast?.(res?.unloaded ? `Unloaded ${modelId} from VRAM` : `Unload requested for ${modelId}`); await fetchHw(); await ctx.refreshTopTelemetry?.(); }
    catch (err) { ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error'); if (btn.isConnected) btn.disabled = false; }
  };
  const paintHw = (hw) => {
    if (!hw) return;
    const { sampledAt: _ignored, ...rest } = hw;
    const sig = JSON.stringify(rest);
    if (sig === lastHwSig) return;
    lastHwSig = sig;
    hwSlot.replaceChildren(buildHardwareGrid(hw, handleUnload));
  };

  const paintFinOps = (finops) => {
    if (!finops) return;
    const sig = JSON.stringify(finops); if (sig === lastFinopsSig) return; lastFinopsSig = sig;
    const roi = [...(finops.roiLeaderboard || finops.efficiencyScatter || [])].sort((a, b) => (a.costPerSurvivingLineUsd ?? Infinity) - (b.costPerSurvivingLineUsd ?? Infinity));
    const convs = finops.spendByConversation || [];
    roiSlot.replaceChildren(h('div', { className: 'mx-usage-grid' },
      buildTableCard('Code Survival ROI', `${roi.length} models`, 'No provenance spans recorded for ROI calculation.',
        ['Model', 'Surviving / Total', 'Survival', 'Spend', '$/Surviving Line'],
        roi.map((r) => {
          const totalLines = Number(r.totalGeneratedLines ?? r.totalLines ?? 0);
          return [
            r.modelId,
            `${r.survivingLines} / ${totalLines}`,
            totalLines > 0
              ? mxSurvivalBar({ pct: Number(r.survivalRate || 0) * 100, providerInput: r.provider || r.modelId })
              : h('span', { className: 'mx-ink-3' }, '—'),
            fmtUsd(r.totalSpendUsd ?? r.costUsd ?? 0),
            r.costPerSurvivingLineUsd != null ? fmtUsd(r.costPerSurvivingLineUsd) : 'N/A',
          ];
        }),
      ),
      buildTableCard('Spend by Conversation', `${convs.length} threads`, 'No conversation-attributed spend recorded yet.',
        ['Conversation', 'Input (Cost)', 'Output (Cost)', 'Tokens', 'Spend', 'Dead-End Waste'],
        convs.map((c) => {
          const leg = Number(c.inputTokens || 0) + Number(c.outputTokens || 0) === 0 && Number(c.totalTokens || 0) > 0;
          return [c.title || c.conversationNodeId, fmtInOutCell(c.inputTokens, 0, null, c.inputCostUsd, leg), fmtInOutCell(c.outputTokens, 0, null, c.outputCostUsd, leg), Number(c.totalTokens || 0).toLocaleString(), fmtUsd(c.spendUsd), fmtUsd(c.deadEndUsd)];
        }),
      ),
    ));
    const tf = finops.timeframe || activeTf;
    chartSlot.replaceChildren(
      buildSpendVelocityChart(finops.spendSeries, tf),
      buildFinOpsCacheCard(finops.cacheSummary, finops.modelBreakdown),
      h('div', { className: 'mx-usage-grid' },
        buildTokenStackChart(finops.tokenStackSeries, tf),
        buildModelInsightsChart(finops.modelTrendSeries, tf),
      ),
    );
    const cards = finops.keyQuotas || finops.keyCards || [];
    quotaSlot.replaceChildren(cards.length
      ? h('div', { className: 'mx-usage-grid' }, cards.map((item) => buildQuotaCard(item, (k) => openEditKeyPolicyModal(ctx, k, () => fetchFinOps(false, false)))))
      : h('section', { className: 'mx-tool-card' }, mxEmptyState({ title: 'No API key quotas', description: 'Add a key in Keys to track daily and monthly budget caps.' })));
    tablesSlot.replaceChildren(
      buildProviderUsageCard(finops.providerBreakdown),
      buildModelUsageCard(finops.modelBreakdown, null, (r) => openEditModelRateModal(ctx, r, finops?.modelPricingByKey?.[`${r.provider}::${r.modelId}`], () => fetchFinOps(false, false))),
      buildQuickChatUsageCard(finops.quickChatBreakdown, finops.totals),
      buildProjectUsageCard(finops.projectBreakdown),
    );
  };

  async function fetchFinOps(silent = false, allowCache = false) {
    const cacheKey = `${activeScope}:${activeTf}`, cached = allowCache ? finopsCache.get(cacheKey) : null;
    if (cached && Date.now() - cached.at < 5000) { if (ctx?.state) ctx.state.finops = cached.data; paintFinOps(cached.data); }
    finopsAbort?.abort(); finopsAbort = new AbortController(); const seq = ++finopsSeq;
    try {
      const d = new Date(), pad = (n) => String(n).padStart(2, '0');
      const dateDay = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      const finops = await ctx.invokeIpc('dashboard:getFinOpsSummary', { dateDay, dateMonth: dateDay.slice(0, 7), timeframe: activeTf, scope: activeScope, tzOffsetMinutes: d.getTimezoneOffset() }, undefined, { signal: finopsAbort.signal });
      if (seq !== finopsSeq) return;
      finopsCache.set(cacheKey, { at: Date.now(), data: finops });
      if (ctx?.state) ctx.state.finops = finops;
      paintFinOps(finops);
    } catch (err) { if (err?.name === 'AbortError') return; if (!silent) ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
  }
  async function fetchHw(silent = false) {
    if (hwInFlight) return; hwInFlight = true;
    try { const hw = await ctx.invokeIpc('dashboard:getHardwareTelemetry'); if (ctx?.state) ctx.state.hardware = hw; paintHw(hw); }
    catch (err) { if (!silent) ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error'); } finally { hwInFlight = false; }
  }

  if (ctx?.state) ctx.state.activeViewCleanup = () => { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } if (hwTimer) { clearInterval(hwTimer); hwTimer = null; } finopsAbort?.abort(); };
  if (ctx?.state?.finops?.timeframe === activeTf && ctx?.state?.finops?.scope === activeScope) paintFinOps(ctx.state.finops);
  if (ctx?.state?.hardware) paintHw(ctx.state.hardware);
  hwTimer = setInterval(() => {
    if (!container.isConnected) { clearInterval(hwTimer); hwTimer = null; return; }
    if (typeof document !== 'undefined' && document.hidden) return;
    void fetchHw(true);
  }, 3000);
  syncPoll();
  await Promise.all([fetchFinOps(false, true), fetchHw(true)]);
}
