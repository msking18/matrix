/** @fileoverview Perspective 2: Warm Obsidian Glass Repository Provenance Treemap, Blame Gutter & Inspector. */
import {
  colorFor, compactModel, el, populateFileSelect, renderInspector,
  renderSpanSummary, shortCost, svgIcon,
} from '../components/provenance-inspector.js';

const fetchJson = async (url, fetcher = fetch) => { const r = await fetcher(url, { headers: { Accept: 'application/json' } }); if (!r.ok) throw new Error(`HTTP ${r.status} loading ${url}`); return r.json(); };
const statusBadgeCls = (st) => (st === 'COMMITTED' ? 'badge badge-openai mono' : st === 'DIRTY' ? 'badge badge-gold mono' : 'badge mono');

function renderTreemap(host, treemap, selectedFile, onSelectFile, onReconcile, reconciling) {
  const shares = treemap.modelShares || [], dirs = treemap.directories || [];
  const humanL = treemap.humanLines ?? shares.filter((s) => s.authorType === 'HUMAN').reduce((n, s) => n + s.lines, 0);
  const llmL = treemap.llmLines ?? Math.max(0, (treemap.totalLines || 0) - humanL);
  const fileCount = dirs.reduce((n, d) => n + (d.files?.length || 0), 0);
  const missingCount = Number(treemap.missingOnDiskCount || 0);
  const card = el('section', 'card card-glow'), head = el('div', 'card-header', null, { flexWrap: 'wrap', gap: '10px' });
  const titleLeft = el('div', null, null, { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' });
  const iconWrap = el('span', null, null, { display: 'inline-flex', padding: '4px', borderRadius: '6px', background: 'rgba(245, 158, 11, 0.16)', color: 'var(--accent-primary)' });
  iconWrap.append(svgIcon(['M6 3v12', 'M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M18 9a9 9 0 0 1-9 9']));
  titleLeft.append(iconWrap, el('h2', 'card-title', 'Repository Provenance Treemap', { fontSize: '13px', textTransform: 'none', color: 'var(--text-primary)' }), el('span', 'pill mono', fileCount > 0 ? `${fileCount} ACTIVE FILE${fileCount === 1 ? '' : 'S'}` : 'NO SPANS YET', { fontSize: '10px', color: fileCount > 0 ? 'var(--accent-primary-bright)' : 'var(--text-muted)', borderColor: fileCount > 0 ? 'rgba(245, 158, 11, 0.32)' : undefined }));
  if (missingCount > 0) titleLeft.append(el('span', 'pill mono', `${missingCount} MISSING ON DISK`, { fontSize: '10px', color: 'var(--accent-warning, #F59E0B)', borderColor: 'rgba(245, 158, 11, 0.4)' }));
  const headRight = el('div', null, null, { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' });
  headRight.append(el('div', 'mono secondary', `Human: ${humanL}L · LLM: ${llmL}L · Cost: $${Number(treemap.totalCostUsd || 0).toFixed(4)} · Files: ${fileCount}`, { fontSize: '11px' }));
  if (typeof onReconcile === 'function') {
    const recBtn = el('button', 'btn btn-sm mono', reconciling ? 'Reconciling…' : 'Reconcile Disk ↻', { fontSize: '11px', padding: '4px 9px' }, { type: 'button', disabled: Boolean(reconciling), title: 'Reconcile provenance spans against current files on disk' });
    recBtn.addEventListener('click', () => { void onReconcile(); });
    headRight.append(recBtn);
  }
  head.append(titleLeft, headRight);
  card.append(head);

  if (shares.length) {
    const legend = el('div', null, null, { display: 'flex', flexWrap: 'wrap', gap: '6px', marginBottom: '10px' });
    for (const s of shares) {
      const c = colorFor(null, s.themeColor, s.authorType), pill = el('span', 'badge mono', null, { borderLeft: `3px solid ${c}` });
      pill.append(el('span', null, '', { width: '6px', height: '6px', borderRadius: '50%', background: c }), el('span', null, `${s.modelId} · ${s.sharePct}% (${s.lines}L)`));
      legend.append(pill);
    }
    card.append(legend);
  }
  const grid = el('div', 'treemap-grid');
  if (!dirs.length) grid.append(el('div', 'empty-state', 'No provenance spans recorded yet.', { width: '100%' }));
  for (const dir of dirs) {
    const dirBox = el('div', 'card', null, { flex: `${Math.max(1, dir.totalLines)} 1 220px`, borderTop: `2px solid ${colorFor(null, dir.themeColor, null)}`, padding: '9px', display: 'flex', flexDirection: 'column', gap: '6px', background: 'rgba(15, 14, 13, 0.72)' });
    const leaves = el('div', null, null, { display: 'flex', flexWrap: 'wrap', gap: '6px' });
    for (const file of dir.files || []) {
      const active = file.filePath === selectedFile, fc = colorFor(null, file.themeColor, file.dominantAuthorType);
      const leaf = el('button', 'btn mono', null, { flex: `${Math.max(1, file.totalLines)} 1 135px`, display: 'block', textAlign: 'left', whiteSpace: 'normal', padding: '7px 9px', fontSize: '11px', borderLeft: `3px solid ${fc}`, borderColor: active ? 'rgba(245, 158, 11, 0.72)' : undefined, background: active ? 'rgba(245, 158, 11, 0.12)' : 'rgba(15, 14, 13, 0.72)', boxShadow: active ? '0 0 18px -4px rgba(245, 158, 11, 0.35)' : undefined }, { type: 'button' });
      leaf.append(el('div', null, file.filePath, { fontWeight: '600', wordBreak: 'break-all', color: active ? 'var(--accent-primary-bright)' : 'var(--text-primary)' }), el('div', 'muted', `${file.totalLines}L · ${file.dominantModelId} · $${Number(file.costUsd || 0).toFixed(4)}`, { fontSize: '10px', marginTop: '2px' }));
      leaf.addEventListener('click', () => onSelectFile(file.filePath));
      leaves.append(leaf);
    }
    dirBox.append(el('div', 'mono secondary', `${dir.directory}/ (${dir.totalLines}L · $${Number(dir.costUsd || 0).toFixed(4)})`, { fontSize: '11px' }), leaves);
    grid.append(dirBox);
  }
  card.append(grid); host.replaceChildren(card);
}

function renderGutter(host, blame, activeSpanId, onSelectSpan) {
  const decByLine = new Map();
  for (const dec of blame.decorations || []) for (let ln = dec.startLine; ln <= dec.endLine; ln += 1) decByLine.set(ln, dec);
  const pane = el('div', 'blame-gutter-pane'), rows = el('div', null, null, { minWidth: '100%', width: 'max-content' });
  const total = Math.max(1, Number(blame.totalLines || blame.lines?.length || 0));
  for (let ln = 1; ln <= total; ln += 1) {
    const dec = decByLine.get(ln), pop = dec?.spanId ? blame.popovers?.[dec.spanId] : null;
    const isT = Boolean(dec?.spanId), isAct = isT && dec.spanId === activeSpanId, bar = colorFor(dec?.provider, dec?.themeColor, dec?.authorType);
    const realSt = pop?.status || dec?.status || null;
    const row = el('div', `blame-line-row${isAct ? ' is-active' : ''}`, null, { borderLeft: `3px solid ${isT ? bar : 'rgba(247,244,239,0.06)'}`, boxShadow: isAct ? `inset 3px 0 12px -4px ${bar}` : undefined, cursor: isT ? 'pointer' : 'default' });
    row.dataset.line = String(ln);
    const baseTip = dec?.hoverLabel || (isT ? `${dec.provider || 'llm'} · ${dec.modelId || 'llm'} · $${Number(pop?.costUsd || 0).toFixed(4)}` : 'Human (untracked)');
    const pill = el('span', null, null, { display: 'flex', alignItems: 'center', gap: '5px', minWidth: 0, overflow: 'hidden' }, { title: realSt ? `${baseTip} [${realSt}]` : baseTip });
    if (ln === dec?.startLine) {
      pill.append(el('span', null, '', { width: '6px', height: '6px', borderRadius: '50%', background: isT ? bar : '#64748B', boxShadow: isT ? `0 0 8px ${bar}` : undefined, flexShrink: '0' }),
        el('span', null, isT ? compactModel(dec.modelId, dec.provider, dec.authorType) : 'human', { color: isT ? 'var(--text-primary)' : 'var(--text-muted)', fontSize: isT ? '11px' : '10.5px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0, flex: '1 1 auto' }));
      if (isT && realSt) pill.append(el('span', statusBadgeCls(realSt), realSt, { padding: '0 4px', fontSize: '8.5px', flexShrink: '0' }));
      if (isT) pill.append(el('span', 'pill', shortCost(pop?.costUsd), { padding: '0 5px', fontSize: '9.5px', flexShrink: '0' }));
    } else pill.append(el('span', null, '│', { color: isT ? bar : 'rgba(148,163,184,0.35)', paddingLeft: '1px', fontWeight: isT ? '600' : '400' }));
    row.append(el('span', 'muted', String(ln).padStart(3, ' '), { textAlign: 'right', userSelect: 'none' }), pill, el('span', null, blame.lines?.[ln - 1] ?? '', { color: isT ? 'var(--text-primary)' : 'var(--text-secondary)', whiteSpace: 'pre' }));
    if (isT) row.addEventListener('click', () => onSelectSpan(dec.spanId, dec));
    rows.append(row);
  }
  pane.append(rows); host.replaceChildren(pane);
}

/** Mounts Perspective 2 (Repository Provenance Treemap, Blame Gutter, AST Span Summary & Inspector). */
export async function mountProvenanceBlameView(container, ctx = {}) {
  if (!ctx?.state?.workspaceDir) {
    const card = el('div', 'card empty-state', null, { margin: 'auto', maxWidth: '460px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '12px', padding: '24px', textAlign: 'center' });
    const btn = el('button', 'btn btn-primary', '← Open Project in Launchpad', null, { type: 'button' });
    btn.addEventListener('click', () => { void ctx?.switchView?.('launchpad'); });
    card.append(el('div', 'secondary', 'No project workspace open — Open a project from Launchpad to inspect repository provenance and blame.'), btn);
    container.replaceChildren(card); return;
  }
  let treemapData = null, blameData = null, activeSpanId = null, activeDec = null, viewMode = 'blame', reconciling = false;
  const root = el('div', 'provenance-view view-stack'), treemapHost = el('div'), mainHost = el('div', null, null, { minWidth: '0' }), inspectorHost = el('div');
  const controls = el('div', 'panel', null, { padding: '10px 12px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px' });
  const select = el('select', 'select select-inline mono', null, { fontSize: '12px', maxWidth: '340px' });
  const subtabBar = el('div', 'subtab-bar');
  const syncTabs = () => { blameBtn.className = `subtab-btn${viewMode === 'blame' ? ' is-active' : ''}`; sumBtn.className = `subtab-btn${viewMode === 'summary' ? ' is-active' : ''}`; };
  const setMode = (m) => { if (viewMode !== m) { viewMode = m; syncTabs(); if (blameData) paintBlame(activeSpanId, activeDec); } };
  const tabBtn = (label, mode, active) => { const b = el('button', `subtab-btn${active ? ' is-active' : ''}`, label, null, { type: 'button' }); b.addEventListener('click', () => setMode(mode)); return b; };
  const blameBtn = tabBtn('Line Blame', 'blame', true), sumBtn = tabBtn('AST Span Summary', 'summary', false);
  subtabBar.append(blameBtn, sumBtn);
  const statusEl = el('span', 'mono secondary', 'Loading provenance...', { fontSize: '11px' });
  const split = el('div', 'split-pane'), fileGroup = el('div', 'topbar-left', null, { flexWrap: 'wrap' });
  fileGroup.append(el('label', 'secondary', 'Blame File:', { fontSize: '12px' }), select, subtabBar);
  controls.append(fileGroup, statusEl); split.append(mainHost, inspectorHost); root.append(treemapHost, controls, split); container.replaceChildren(root);

  const paintTreemap = () => {
    if (treemapData) renderTreemap(treemapHost, treemapData, blameData?.filePath, (f) => { void loadBlame(f); }, typeof ctx.invokeIpc === 'function' ? reconcileDisk : null, reconciling);
  };
  const jumpToLine = (spanId, dec, ln) => { viewMode = 'blame'; syncTabs(); paintBlame(spanId, dec); mainHost.querySelector(`[data-line="${ln}"]`)?.scrollIntoView?.({ block: 'center', behavior: 'smooth' }); };
  const paintBlame = (spanId, dec) => {
    activeSpanId = spanId; activeDec = dec || null;
    if (viewMode === 'summary') renderSpanSummary(mainHost, blameData, activeSpanId, paintBlame, jumpToLine);
    else renderGutter(mainHost, blameData, activeSpanId, paintBlame);
    const activePop = activeSpanId ? blameData.popovers?.[activeSpanId] : null;
    renderInspector(inspectorHost, activePop, activeDec, ctx);
    const realSt = activePop?.status || activeDec?.status;
    const badge = inspectorHost.querySelector?.('.card-header .badge');
    if (badge && realSt) { badge.className = statusBadgeCls(realSt); badge.textContent = realSt; }
  };
  const doFetch = typeof ctx.authedFetch === 'function' ? ctx.authedFetch : fetch;
  const wsId = ctx?.state?.workspaceId ? String(ctx.state.workspaceId).trim() : '';
  const withWs = (base, extra = '') => { const parts = [extra, wsId ? `workspaceId=${encodeURIComponent(wsId)}` : ''].filter(Boolean); return parts.length ? `${base}?${parts.join('&')}` : base; };
  const loadBlame = async (filePath) => {
    blameData = await fetchJson(withWs('/api/provenance/blame', filePath ? `filePath=${encodeURIComponent(filePath)}` : ''), doFetch);
    if (ctx.state) ctx.state.selectedFilePath = blameData.filePath;
    populateFileSelect(select, blameData, ctx.state?.workspaceFiles);
    const tracked = (blameData.decorations || []).filter((d) => d.spanId);
    statusEl.textContent = `${blameData.filePath} · ${tracked.length} spans · ${blameData.totalLines} lines`;
    paintTreemap();
    const first = tracked[0] || null; paintBlame(first?.spanId || null, first);
  };
  const reconcileDisk = async () => {
    if (reconciling || typeof ctx.invokeIpc !== 'function') return;
    reconciling = true; paintTreemap();
    try {
      const res = await ctx.invokeIpc('provenance:reconcileWorkspace');
      treemapData = await fetchJson(withWs('/api/provenance/treemap'), doFetch);
      await loadBlame(blameData?.filePath);
      ctx.showToast?.(`Reconciled disk: ${res?.renamed ?? 0} renamed, ${res?.deleted ?? 0} deleted, ${res?.reconciled ?? 0} updated`, 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ctx.showToast?.(`Disk reconcile failed: ${msg}`, 'error');
    } finally { reconciling = false; paintTreemap(); }
  };
  const ensureWorkspaceFiles = async () => {
    if (Array.isArray(ctx.state?.workspaceFiles) || typeof ctx.invokeIpc !== 'function') return;
    try {
      const ws = await ctx.invokeIpc('workspace:getContext'), files = Array.isArray(ws?.workspaceFiles) ? ws.workspaceFiles : [];
      if (ctx.state) ctx.state.workspaceFiles = files;
      if (blameData) populateFileSelect(select, blameData, files);
    } catch { /* ignore workspace discovery failure */ }
  };

  select.addEventListener('change', () => { void loadBlame(select.value); });
  try {
    const wsPromise = ensureWorkspaceFiles();
    treemapData = await fetchJson(withWs('/api/provenance/treemap'), doFetch);
    await loadBlame(ctx.state?.selectedFilePath);
    await wsPromise;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    statusEl.textContent = `Error: ${msg}`; ctx.showToast?.(`Provenance load failed: ${msg}`, 'error');
  }
}
