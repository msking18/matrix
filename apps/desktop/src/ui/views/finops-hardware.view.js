/** @fileoverview Perspective 3: FinOps Quota Center, Code Survival ROI & Live Hardware Governor. */
import { buildSpendSparkline, buildSpendVelocityChart } from '../components/finops-charts.js';
import { buildTableCard, exportFinOpsCsv, fmtInOutCell, buildProviderUsageCard, buildModelUsageCard, buildProjectUsageCard, buildImpromptuUsageCard } from '../components/finops-tables.js';
import { openEditKeyPolicyModal } from '../components/vault-key-edit-modal.js';
import { openEditModelRateModal } from '../components/finops-rate-modal.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const PROVIDER_BADGE = {
  gemini: 'badge-gemini', anthropic: 'badge-anthropic', openai: 'badge-openai', openrouter: 'badge-openrouter',
  groq: 'badge-groq', deepseek: 'badge-deepseek', xai: 'badge-xai', mistral: 'badge-mistral', together: 'badge-together', cerebras: 'badge-cerebras',
  ollama: 'badge-local', 'lm-studio': 'badge-local', 'llama-cpp': 'badge-local', vllm: 'badge-local',
};
const TIMEFRAMES = [['live', '24h Live'], ['today', 'Today'], ['7d', '7D'], ['30d', '30D'], ['all', 'All-Time']];

const el = (tag, cls, text, styles, props) => { const n = Object.assign(document.createElement(tag), props || {}); if (cls) n.className = cls; if (text !== undefined && text !== null) n.textContent = String(text); if (styles) Object.assign(n.style, styles); return n; };
const svgEl = (tag, attrs, kids = []) => { const n = document.createElementNS(SVG_NS, tag); for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, String(v)); for (const c of kids) n.appendChild(c); return n; };
const fmtUsd = (n) => `$${Number(n || 0).toFixed(4)}`;
const fmtPct = (n) => `${Number(n || 0).toFixed(1)}%`;

function makeMeter(pct, withTicks = false) {
  const clamped = Math.max(0, Math.min(100, Number(pct || 0))), wrap = el('div', withTicks ? 'meter meter-ticks' : 'meter');
  wrap.appendChild(el('div', `meter-fill${clamped >= 100 ? ' is-danger' : clamped >= 80 ? ' is-warn' : ''}`, null, { width: `${clamped}%` }));
  if (withTicks) wrap.append(el('div', 'meter-tick-80', null, null, { title: '80% Soft Throttle' }), el('div', 'meter-tick-95', null, null, { title: '95% Hard Governor' }));
  return wrap;
}

function buildKpiGrid(finops, activeTf) {
  const [t, tb, cards, roi] = [finops?.totals || {}, finops?.tokenBreakdown || {}, finops?.keyQuotas || finops?.keyCards || [], finops?.roiLeaderboard || finops?.efficiencyScatter || []];
  const [totalSpend, wasteUsd] = [Number(t.monthlySpendUsd || t.dailySpendUsd || 0), Number(finops?.deadEndWaste?.wastedCostUsd ?? t.deadEndWasteUsd ?? 0)];
  const survPct = totalSpend > 0 ? Math.max(0, Math.min(100, ((totalSpend - wasteUsd) / totalSpend) * 100)) : 100;
  const [wastePct, activeKeys] = [Math.max(0, 100 - survPct), cards.filter((c) => (c.key?.status || c.status) === 'ACTIVE').length];
  const [inT, outT, cacheT, reasonT] = [Number(tb.inputTokens || 0), Number(tb.outputTokens || 0), Number(tb.cachedReadTokens || 0), Number(tb.reasoningTokens || 0)];
  const tokTotal = Math.max(1, inT + outT + cacheT + reasonT);
  const [c1, c1Head] = [el('div', 'kpi-card card-glow'), el('div', 'card-header', null, { marginBottom: '4px' })];
  c1Head.append(el('span', 'kpi-label', 'Spend Today / Window', { marginBottom: '0' }), el('span', 'badge badge-gold mono', String(finops?.timeframe || activeTf || 'live').toUpperCase()));
  c1.append(c1Head, el('div', 'kpi-value', `${fmtUsd(t.dailySpendUsd)} / ${fmtUsd(t.monthlySpendUsd)}`), el('div', 'muted mono', `${Number(t.dailyTokens || 0).toLocaleString()} / ${Number(t.monthlyTokens || 0).toLocaleString()} tok`, { fontSize: '11px', marginBottom: '6px' }), buildSpendSparkline(finops?.spendSeries));
  const [c2, segBar, c2Meta] = [el('div', 'kpi-card'), el('div', 'meter', null, { display: 'flex', gap: '2px', padding: '1px', height: '9px', margin: '8px 0 6px' }), el('div', 'card-header', null, { marginBottom: '0', fontSize: '10.5px' })];
  segBar.append(el('div', null, null, { width: `${survPct}%`, height: '100%', borderRadius: '999px 0 0 999px', background: 'linear-gradient(90deg, #10B981, #34D399)' }), el('div', null, null, { width: `${wastePct}%`, height: '100%', borderRadius: '0 999px 999px 0', background: 'linear-gradient(90deg, #E11D48, #FB7185)' }));
  c2Meta.append(el('span', 'mono', `Productive ${fmtPct(survPct)}`, { color: '#34D399' }), el('span', 'mono', `Waste ${fmtPct(wastePct)}`, { color: '#FB7185' }));
  c2.append(el('div', 'kpi-label', 'Dead-End Waste & Survival'), el('div', 'kpi-value', fmtUsd(wasteUsd)), segBar, c2Meta, el('div', 'muted mono', `${roi.length} models · ${fmtPct(finops?.deadEndWaste?.survivalPct ?? survPct)} line survival`, { fontSize: '10.5px', marginTop: '4px' }));
  const [c3, c3Head] = [el('div', 'kpi-card'), el('div', 'card-header', null, { marginBottom: '4px' })];
  c3Head.append(el('span', 'kpi-label', 'Active Vault Keys & Cache', { marginBottom: '0' }), el('span', 'badge badge-openai mono', `Cache Hit ${fmtPct(Number(t.cacheHitEfficiency || 0) * 100)}`));
  c3.append(c3Head, el('div', 'kpi-value', `${activeKeys} / ${cards.length}`), el('div', 'muted mono', `${cards.length} sealed quotas configured`, { fontSize: '11px', marginTop: '6px' }));
  const [c4, stackBar, legend] = [el('div', 'kpi-card'), el('div', 'token-stack-bar', null, { margin: '8px 0' }), el('div', 'wb-chip-row', null, { fontSize: '10.5px', gap: '8px' })];
  for (const [cls, val] of [['token-seg-in', inT], ['token-seg-out', outT], ['token-seg-cache', cacheT], ['token-seg-reason', reasonT]]) stackBar.appendChild(el('div', cls, null, { width: `${(val / tokTotal) * 100}%` }));
  for (const [color, lbl, val] of [['#94A3B8', 'In', inT], ['#F59E0B', 'Out', outT], ['#34D399', 'Cache', cacheT], ['#C084FC', 'Reason', reasonT]]) { const it = el('span', 'mono muted', null, { display: 'inline-flex', alignItems: 'center', gap: '4px' }); it.append(el('span', null, null, { width: '7px', height: '7px', borderRadius: '50%', background: color }), document.createTextNode(`${lbl}: ${val.toLocaleString()}`)); legend.appendChild(it); }
  c4.append(el('div', 'kpi-label', 'Token Distribution (In / Out)'), el('div', 'kpi-value', `${inT.toLocaleString()} / ${outT.toLocaleString()}`), stackBar, legend);
  if (t.inputCostUsd != null || t.outputCostUsd != null) c4.append(el('div', 'muted mono', `In ${fmtUsd(t.inputCostUsd)} / Out ${fmtUsd(t.outputCostUsd)}`, { fontSize: '10.5px', marginTop: '4px' }));
  const kpis = el('div', 'kpi-grid'); kpis.append(c1, c2, c3, c4); return kpis;
}

function buildHardwareGrid(hw, onUnload) {
  const [grid, hostCard, modelsCard, hHead, mHead] = [el('div', 'grid-2'), el('div', 'card view-stack'), el('div', 'card view-stack'), el('div', 'card-header'), el('div', 'card-header')];
  hHead.append(el('h3', 'card-title', 'Live Host Hardware Governor'), el('span', 'badge badge-openai mono', hw?.sampledAt ? new Date(hw.sampledAt).toLocaleTimeString() : 'Live'));
  const [cpuPct, ramPct, gpus, locals] = [Number(hw?.cpuUtilizationPct || 0), Number(hw?.ramUtilizationPct || 0), hw?.gpus || [], hw?.activeLocalModels || []];
  hostCard.append(hHead, el('div', 'field-label mono', `CPU Utilization: ${fmtPct(cpuPct)}`), makeMeter(cpuPct, true), el('div', 'field-label mono', `System RAM: ${Math.round(hw?.ramUsedMb || 0)} / ${Math.round(hw?.ramTotalMb || 0)} MB (${fmtPct(ramPct)})`), makeMeter(ramPct, true));
  if (!gpus.length) hostCard.append(el('span', 'badge mono', 'No discrete GPU detected'));
  for (const g of gpus) hostCard.append(el('div', 'field-label mono', `${g.name}: ${Math.round(g.vramUsedMb)} / ${Math.round(g.vramTotalMb)} MB VRAM (${fmtPct(g.vramUtilizationPct)}) · GPU ${fmtPct(g.utilizationPct)}${g.temperatureCelsius != null ? ` · ${g.temperatureCelsius}°C` : ''}`), makeMeter(g.vramUtilizationPct, true));
  mHead.append(el('h3', 'card-title', 'Active Local Models in VRAM (Ollama /api/ps)'), el('span', 'badge mono', `${locals.length} loaded`));
  modelsCard.append(mHead);
  if (!locals.length) modelsCard.append(el('div', 'empty-state', 'No active local models loaded in VRAM.'));
  for (const m of locals) {
    const [row, left, spillPct] = [el('div', 'toggle-row'), el('div', 'topbar-left'), m.offloadToCpuPct ?? Math.max(0, Math.round((1 - (m.gpuResidencyRatio ?? 1)) * 100))];
    left.append(el('span', 'badge badge-local mono', m.runtime || 'ollama'), el('span', 'mono', m.modelId), el('span', 'mono muted', `${Math.round(m.vramSizeMb)} MB VRAM`));
    if (m.cpuSpillDetected || spillPct > 0) left.append(el('span', 'badge badge-danger mono', `CPU Spill ${spillPct}%`));
    const btn = el('button', 'btn btn-sm btn-danger', 'Unload VRAM', null, { type: 'button' });
    btn.addEventListener('click', () => { void onUnload(m.modelId, btn); });
    row.append(left, btn); modelsCard.appendChild(row);
  }
  grid.append(hostCard, modelsCard);
  return grid;
}

function buildQuotaCard(item, onEdit) {
  const [k, q] = [item.key || item, item.quota || {}];
  const maxPct = Number(q.maxUtilizationPct || 0) * 100;
  const [card, head, left, right] = [el('div', 'card'), el('div', 'card-header'), el('div', 'wb-chip-row', null, { alignItems: 'center' }), el('div', 'wb-chip-row', null, { gap: '6px', alignItems: 'center' })];
  left.append(el('span', `badge ${PROVIDER_BADGE[k.provider] || ''} mono`, k.provider), el('strong', null, k.label), el('span', 'mono muted', k.keyHint));
  if (k.isFreeTier) left.append(el('span', 'badge badge-openai mono', 'FREE TIER'));
  const statusBadge = q.hardLimitReached || maxPct >= 100 ? el('span', 'badge badge-danger', 'HARD STOP >=100%') : q.softAlertTriggered || maxPct >= 80 ? el('span', 'badge badge-gold', `WARN ${Math.round(maxPct)}%`) : el('span', 'badge badge-openai', k.status || 'ACTIVE');
  if (onEdit) { const eb = el('button', 'btn btn-xs btn-ghost', 'Edit Caps', null, { type: 'button' }); eb.addEventListener('click', () => onEdit(k)); right.append(eb); }
  right.append(statusBadge);
  head.append(left, right);
  const [dPct, mPct] = k.isFreeTier ? [0, 0] : [k.dailyBudgetUsd ? (Number(item.dailySpendUsd || 0) / k.dailyBudgetUsd) * 100 : 0, k.monthlyBudgetUsd ? (Number(item.monthlySpendUsd || 0) / k.monthlyBudgetUsd) * 100 : 0];
  const [dCap, mCap] = k.isFreeTier ? ['Free ($0)', 'Free ($0)'] : [k.dailyBudgetUsd ? fmtUsd(k.dailyBudgetUsd) : '∞', k.monthlyBudgetUsd ? fmtUsd(k.monthlyBudgetUsd) : '∞'];
  const runway = k.isFreeTier ? '∞ (Free Tier)' : q.projectedRunwayDays != null ? `${Number(q.projectedRunwayDays).toFixed(1)}d` : Number(item.dailySpendUsd || 0) > 0 && k.monthlyBudgetUsd ? `${Math.max(0, (k.monthlyBudgetUsd - Number(item.monthlySpendUsd || 0)) / Number(item.dailySpendUsd)).toFixed(1)}d` : '∞ (Idle)';
  const dSplit = item.dailyInputCostUsd != null || item.dailyOutputCostUsd != null ? ` (In ${fmtUsd(item.dailyInputCostUsd)} / Out ${fmtUsd(item.dailyOutputCostUsd)})` : '';
  const mSplit = item.monthlyInputCostUsd != null || item.monthlyOutputCostUsd != null ? ` (In ${fmtUsd(item.monthlyInputCostUsd)} / Out ${fmtUsd(item.monthlyOutputCostUsd)})` : '';
  const tokLine = `Tokens: Daily ${Number(item.dailyTokens || 0).toLocaleString()} (In ${Number(item.dailyInputTokens || 0).toLocaleString()} / Out ${Number(item.dailyOutputTokens || 0).toLocaleString()}) · Monthly ${Number(item.monthlyTokens || 0).toLocaleString()} tok`;
  card.append(head, el('div', 'field-label mono', `Daily: ${fmtUsd(item.dailySpendUsd)}${dSplit} / ${dCap}`), makeMeter(dPct), el('div', 'field-label mono', `Monthly: ${fmtUsd(item.monthlySpendUsd)}${mSplit} / ${mCap}`, { marginTop: '6px' }), makeMeter(mPct), el('div', 'muted mono', tokLine, { marginTop: '6px', fontSize: '10.5px' }), el('div', 'muted mono', `${k.remoteCreditRemainingUsd != null ? `OpenRouter credit: ${fmtUsd(k.remoteCreditRemainingUsd)} · ` : ''}Runway: ${runway}`, { marginTop: '4px', fontSize: '11px' }));
  return card;
}

/**
 * Mounts the FinOps Quota Center, Code Survival ROI, and Hardware Governor view.
 * @param {HTMLElement} container Target host element for the view.
 * @param {{ invokeIpc: Function, state?: Record<string, any>, openSettingsDrawer?: Function, refreshTopTelemetry?: Function, showToast?: Function }} ctx Shell IPC context.
 * @returns {Promise<void>}
 */
export async function mountFinOpsHardwareView(container, ctx) {
  const hasWs = Boolean(ctx?.state?.workspaceDir);
  let activeTf = 'live', activeScope = hasWs ? (ctx?.state?.finopsScope === 'all' ? 'all' : 'workspace') : 'all';
  let pollTimer = null, hwTimer = null, hwInFlight = false, finopsSeq = 0, finopsAbort = null, lastFinopsSig = '', lastHwSig = '';
  const finopsCache = new Map();
  const [stack, header, titleLeft, iconBox, titleWrap, titleRow, actions, scopeBar, tfBar, body] = [el('div', 'view-stack'), el('div', 'view-header'), el('div', 'wb-chip-row', null, { gap: '12px', alignItems: 'center' }), el('div', 'finops-header-icon'), el('div'), el('div', 'wb-chip-row', null, { gap: '8px', alignItems: 'center' }), el('div', 'wb-chip-row', null, { gap: '8px', alignItems: 'center' }), el('div', 'protocol-pills'), el('div', 'protocol-pills'), el('div', 'view-stack')];
  iconBox.appendChild(svgEl('svg', { width: '18', height: '18', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2' }, [svgEl('path', { d: 'M3 3v18h18' }), svgEl('path', { d: 'M7 15l4-4 4 3 5-7' })]));
  const [tfBadge, scopeBadge] = [el('span', 'badge badge-gemini mono', '24H LIVE'), el('span', 'badge badge-openai mono', activeScope === 'all' ? 'ALL PROJECTS' : 'THIS WORKSPACE')];
  titleRow.append(el('h2', 'view-title', 'FinOps Quota Center & Hardware Telemetry'), el('span', 'badge badge-gold mono', 'CTRL+3'), tfBadge, scopeBadge);
  titleWrap.append(titleRow, el('div', 'muted', 'Real-time LLM unit economics, survival yield, VRAM allocation & governor enforcement.', { fontSize: '11.5px' }));
  titleLeft.append(iconBox, titleWrap);
  const [csvBtn, govBtn, refreshBtn] = [el('button', 'btn btn-sm', 'Export CSV', null, { type: 'button' }), el('button', 'btn btn-sm', '⚙ Governor Rules', null, { type: 'button' }), el('button', 'btn btn-sm btn-primary', 'Refresh Telemetry', null, { type: 'button' })];
  const [kpisSlot, chartSlot, hwSlot, restSlot] = [el('div'), el('div'), el('div'), el('div', 'view-stack')];
  body.append(kpisSlot, chartSlot, hwSlot, restSlot);

  if (hasWs) {
    for (const [id, label] of [['workspace', 'This Workspace'], ['all', 'All Projects']]) {
      const p = el('button', `protocol-pill${id === activeScope ? ' is-active' : ''}`, label, null, { type: 'button' });
      p.addEventListener('click', () => { activeScope = id; if (ctx?.state) ctx.state.finopsScope = id; scopeBadge.textContent = id === 'all' ? 'ALL PROJECTS' : 'THIS WORKSPACE'; for (const b of scopeBar.children) b.classList.toggle('is-active', b === p); void fetchFinOps(false, true); });
      scopeBar.appendChild(p);
    }
  }
  const syncPoll = () => {
    if (pollTimer) clearInterval(pollTimer);
    const ms = activeTf === 'live' ? 1500 : Math.max(2000, Number(ctx?.state?.settings?.telemetryPollIntervalMs ?? 10000));
    pollTimer = setInterval(() => { if (!container.isConnected) { clearInterval(pollTimer); pollTimer = null; return; } void fetchFinOps(true); }, ms);
  };
  for (const [id, label] of TIMEFRAMES) {
    const p = el('button', `protocol-pill${id === activeTf ? ' is-active' : ''}`, label, null, { type: 'button' });
    p.addEventListener('click', () => { activeTf = id; tfBadge.textContent = label.toUpperCase(); for (const b of tfBar.children) b.classList.toggle('is-active', b === p); syncPoll(); void fetchFinOps(false, true); });
    tfBar.appendChild(p);
  }
  csvBtn.addEventListener('click', () => exportFinOpsCsv(ctx?.state?.finops, activeTf));
  govBtn.addEventListener('click', () => { void ctx.openSettingsDrawer?.(); });
  actions.append(...(hasWs ? [scopeBar] : []), tfBar, csvBtn, govBtn, refreshBtn); header.append(titleLeft, actions); stack.append(header, body); container.replaceChildren(stack);

  const handleUnload = async (modelId, btn) => {
    btn.disabled = true;
    try { const res = await ctx.invokeIpc('hardware:unloadLocalModel', { modelId }); ctx.showToast?.(res?.unloaded ? `Unloaded ${modelId} from VRAM` : `Unload requested for ${modelId}`); await fetchHw(); await ctx.refreshTopTelemetry?.(); }
    catch (err) { ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error'); if (btn.isConnected) btn.disabled = false; }
  };
  const paintHw = (hw) => {
    if (!hw) return;
    const sig = JSON.stringify(hw); if (sig === lastHwSig) return; lastHwSig = sig;
    hwSlot.replaceChildren(buildHardwareGrid(hw, handleUnload));
  };
  const paintFinOps = (finops) => {
    if (!finops) return;
    tfBadge.textContent = finops.timeframe === 'live' ? '24H LIVE' : String(finops.timeframe || activeTf).toUpperCase();
    const sig = JSON.stringify(finops); if (sig === lastFinopsSig) return; lastFinopsSig = sig;
    kpisSlot.replaceChildren(buildKpiGrid(finops, activeTf));
    chartSlot.replaceChildren(buildSpendVelocityChart(finops.spendSeries, finops.timeframe || activeTf));
    const [cards, t, quotaGrid, restNodes] = [finops.keyQuotas || finops.keyCards || [], finops.totals || {}, el('div', 'grid-2'), []];
    for (const item of cards) quotaGrid.appendChild(buildQuotaCard(item, (k) => openEditKeyPolicyModal(ctx, k, () => fetchFinOps(false, false))));
    const impromptuUsd = Number(t.impromptuSpendUsd || 0);
    const keyedUsd = Number(t.keyedWindowSpendUsd ?? cards.reduce((a, c) => a + Number(c.monthlySpendUsd || 0), 0));
    const unkeyedUsd = Math.max(0, Number(t.monthlySpendUsd || t.dailySpendUsd || 0) - impromptuUsd - keyedUsd);
    if (impromptuUsd > 0 || Number(t.impromptuTokens || 0) > 0 || unkeyedUsd > 0.00005) {
      const [uc, uh] = [el('div', 'card'), el('div', 'card-header')];
      uh.append(el('span', 'badge badge-local', 'Impromptu & Unkeyed Spend'), el('span', 'mono', fmtUsd(impromptuUsd + unkeyedUsd)));
      const desc = [impromptuUsd > 0 || Number(t.impromptuTokens || 0) > 0 ? `Global impromptu chats: ${fmtUsd(impromptuUsd)} (${Number(t.impromptuTokens || 0).toLocaleString()} tok)` : '', unkeyedUsd > 0.00005 ? `Unkeyed / local turns: ${fmtUsd(unkeyedUsd)}` : ''].filter(Boolean).join(' · ');
      uc.append(uh, el('div', 'muted mono', desc)); quotaGrid.appendChild(uc);
    }
    restNodes.push(quotaGrid.children.length ? quotaGrid : el('div', 'empty-state', 'No API key quotas configured yet.'));
    restNodes.push(buildProviderUsageCard(finops.providerBreakdown, PROVIDER_BADGE), buildModelUsageCard(finops.modelBreakdown, PROVIDER_BADGE, (r) => openEditModelRateModal(ctx, r, finops?.modelPricingByKey?.[`${r.provider}::${r.modelId}`], () => fetchFinOps(false, false))), buildImpromptuUsageCard(finops.impromptuBreakdown, t, PROVIDER_BADGE), buildProjectUsageCard(finops.projectBreakdown));
    const [roi, convs, tablesGrid] = [finops.roiLeaderboard || finops.efficiencyScatter || [], finops.spendByConversation || [], el('div', 'grid-2')];
    tablesGrid.append(
      buildTableCard('Code Survival ROI Leaderboard', `${roi.length} models`, 'No provenance spans recorded for ROI calculation.', ['Model', 'Surviving / Total', 'Survival %', 'Spend', '$/Surviving Line'], roi.map((r) => [r.modelId, `${r.survivingLines} / ${r.totalGeneratedLines ?? r.totalLines ?? 0}`, fmtPct(Number(r.survivalRate || 0) * 100), fmtUsd(r.totalSpendUsd ?? r.costUsd ?? 0), r.costPerSurvivingLineUsd != null ? fmtUsd(r.costPerSurvivingLineUsd) : 'N/A'])),
      buildTableCard('Spend by Conversation', `${convs.length} threads`, 'No conversation-attributed spend recorded yet.', ['Conversation', 'Input (Cost)', 'Output (Cost)', 'Tokens', 'Spend', 'Dead-End Waste'], convs.map((c) => { const leg = Number(c.inputTokens || 0) + Number(c.outputTokens || 0) === 0 && Number(c.totalTokens || 0) > 0; return [c.title || c.conversationNodeId, fmtInOutCell(c.inputTokens, 0, null, c.inputCostUsd, leg), fmtInOutCell(c.outputTokens, 0, null, c.outputCostUsd, leg), Number(c.totalTokens || 0).toLocaleString(), fmtUsd(c.spendUsd), fmtUsd(c.deadEndUsd)]; })),
    );
    restNodes.push(tablesGrid); restSlot.replaceChildren(...restNodes);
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
      if (finops?.scope) scopeBadge.textContent = finops.scope === 'all' ? 'ALL PROJECTS' : 'THIS WORKSPACE';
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
  refreshBtn.addEventListener('click', () => { void fetchFinOps(false, false); void fetchHw(false); });
  hwTimer = setInterval(() => { if (!container.isConnected) { clearInterval(hwTimer); hwTimer = null; return; } void fetchHw(true); }, 3000);
  syncPoll();
  await Promise.all([fetchFinOps(false, true), fetchHw(true)]);
}
