/** @fileoverview Perspective 2: Repository Provenance Treemap, Blame Gutter & Inspector. */
import { h } from '../components/dom.js';
import { mxButton, mxEmptyState, mxProviderChip, mxSegmented, mxStatus } from '../components/mx-primitives.js';
import {
  compactModel, populateFileSelect, renderInspector,
  renderSpanSummary, shortCost, spineVar,
} from '../components/provenance-inspector.js';

const fetchJson = async (url, fetcher = fetch) => {
  const r = await fetcher(url, { headers: { Accept: 'application/json' } });
  if (!r.ok) throw new Error(`HTTP ${r.status} loading ${url}`);
  return r.json();
};

function renderTreemap(host, treemap, selectedFile, onSelectFile, onReconcile, reconciling) {
  const shares = treemap.modelShares || [], dirs = treemap.directories || [];
  const humanL = treemap.humanLines ?? shares.filter((s) => s.authorType === 'HUMAN').reduce((n, s) => n + s.lines, 0);
  const llmL = treemap.llmLines ?? Math.max(0, (treemap.totalLines || 0) - humanL);
  const fileCount = dirs.reduce((n, d) => n + (d.files?.length || 0), 0);
  const missingCount = Number(treemap.missingOnDiskCount || 0);

  const legend = shares.length ? h('div', { className: 'mx-tool-meta' }, shares.map((s) =>
    mxProviderChip(s.authorType === 'HUMAN' ? 'human' : s.provider || s.modelId, {
      showGateway: false,
      modelLabel: `${s.modelId} · ${s.sharePct}% (${s.lines}L)`,
    }),
  )) : null;

  const grid = dirs.length ? h('div', { className: 'mx-treemap-grid' }, dirs.map((dir) =>
    h('div', {
      className: 'mx-treemap-dir',
      vars: { 'mx-flex': Math.max(1, dir.totalLines), 'mx-spine': spineVar(dir.dominantProvider || dir.themeColor, null) },
    },
      h('div', { className: 'mx-meta-line mx-tabular' }, `${dir.directory}/ (${dir.totalLines}L · $${Number(dir.costUsd || 0).toFixed(4)})`),
      h('div', { className: 'mx-treemap-leaves' }, (dir.files || []).map((file) =>
        h('button', {
          className: 'mx-treemap-leaf',
          type: 'button',
          dataset: { active: String(file.filePath === selectedFile) },
          vars: { 'mx-flex': Math.max(1, file.totalLines), 'mx-spine': spineVar(file.dominantProvider || file.themeColor, file.dominantAuthorType) },
          onClick: () => onSelectFile(file.filePath),
        },
          h('strong', { className: 'mx-mono' }, file.filePath),
          h('span', { className: 'mx-meta-line mx-tabular' }, `${file.totalLines}L · ${file.dominantModelId} · $${Number(file.costUsd || 0).toFixed(4)}`),
        ),
      )),
    ),
  )) : mxEmptyState({ title: 'No provenance spans yet', description: 'AI edits and file attributions in this workspace will appear here.' });

  host.replaceChildren(h('section', { className: 'mx-tool-card' },
    h('div', { className: 'mx-tool-head' },
      h('div', { className: 'mx-tool-meta' },
        h('h2', { className: 'mx-sec-title' }, 'Repository Provenance'),
        h('span', { className: 'mx-tag' }, fileCount > 0 ? `${fileCount} active file${fileCount === 1 ? '' : 's'}` : '0 spans'),
        missingCount > 0 ? h('span', { className: 'mx-tag', dataset: { tone: 'warn' } }, `${missingCount} missing on disk`) : null,
      ),
      h('div', { className: 'mx-tool-actions' },
        h('span', { className: 'mx-meta-line mx-tabular' }, `Human: ${humanL}L · LLM: ${llmL}L · $${Number(treemap.totalCostUsd || 0).toFixed(4)}`),
        typeof onReconcile === 'function' ? mxButton({
          label: reconciling ? 'Reconciling...' : 'Reconcile Disk',
          iconName: 'refresh',
          size: 'sm',
          disabled: Boolean(reconciling),
          title: 'Reconcile provenance spans against current files on disk',
          onClick: () => { void onReconcile(); },
        }) : null,
      ),
    ),
    legend,
    grid,
  ));
}

function renderGutter(host, blame, activeSpanId, onSelectSpan) {
  const decByLine = new Map();
  for (const dec of blame.decorations || []) {
    for (let ln = dec.startLine; ln <= dec.endLine; ln += 1) decByLine.set(ln, dec);
  }
  const total = Math.max(1, Number(blame.totalLines || blame.lines?.length || 0));
  const rows = [];

  for (let ln = 1; ln <= total; ln += 1) {
    const dec = decByLine.get(ln);
    const pop = dec?.spanId ? blame.popovers?.[dec.spanId] : null;
    const isT = Boolean(dec?.spanId);
    const isAct = isT && dec.spanId === activeSpanId;
    const realSt = pop?.status || dec?.status || null;
    const lowConf = typeof dec?.confidence === 'number' && dec.confidence < 0.7;
    const tip = dec?.hoverLabel || (isT ? `${dec.provider || 'llm'} · ${dec.modelId || 'llm'} · $${Number(pop?.costUsd || 0).toFixed(4)}` : 'Human (untracked)');

    const pillKids = [];
    if (ln === dec?.startLine) {
      pillKids.push(h('span', { className: 'mx-mono' }, isT ? compactModel(dec.modelId, dec.provider, dec.authorType) : 'human'));
      if (isT && realSt) pillKids.push(mxStatus(realSt === 'COMMITTED' ? 'done' : realSt === 'DIRTY' ? 'needs-you' : 'active', { text: realSt }));
      if (isT) pillKids.push(h('span', { className: 'mx-tag mx-tabular' }, shortCost(pop?.costUsd)));
    } else if (isT) {
      pillKids.push(h('span', { className: 'mx-meta-line' }, '│'));
    }

    rows.push(h('div', {
      className: 'mx-blame-row',
      dataset: {
        line: String(ln),
        active: isAct ? 'true' : undefined,
        clickable: isT ? 'true' : undefined,
        lowConf: lowConf ? 'true' : undefined,
      },
      vars: { 'mx-spine': isT ? spineVar(dec?.provider, dec?.authorType) : 'transparent' },
      onClick: isT ? () => onSelectSpan(dec.spanId, dec) : undefined,
    },
      h('span', { className: 'mx-blame-ln' }, String(ln)),
      h('span', { className: 'mx-blame-gutter-pill', title: realSt ? `${tip} [${realSt}]` : tip }, pillKids),
      h('span', { className: 'mx-blame-code' }, blame.lines?.[ln - 1] ?? ''),
    ));
  }

  host.replaceChildren(h('div', { className: 'mx-blame-pane' }, h('div', { className: 'mx-blame-rows' }, rows)));
}

/** Mounts Perspective 2 (Repository Provenance Treemap, Blame Gutter, AST Span Summary & Inspector). */
export async function mountProvenanceBlameView(container, ctx = {}) {
  if (!ctx?.state?.workspaceDir) {
    container.replaceChildren(h('div', { className: 'mx-prov-view' }, mxEmptyState({
      title: 'No project open',
      description: 'Open a project from Home to inspect repository provenance and blame.',
      actions: [mxButton({ label: 'Open project', variant: 'primary', onClick: () => { void ctx?.switchView?.('launchpad'); } })],
    })));
    return;
  }

  let treemapData = null, blameData = null, activeSpanId = null, activeDec = null, viewMode = 'blame', reconciling = false;
  const treemapHost = h('div'), mainHost = h('div'), inspectorHost = h('div');
  const select = h('select', { className: 'mx-select mx-mono' });
  const statusEl = h('span', { className: 'mx-meta-line' }, 'Loading provenance...');

  const modeSeg = mxSegmented({
    ariaLabel: 'Provenance mode',
    value: viewMode,
    items: [['blame', 'Line blame'], ['summary', 'AST spans']],
    onChange: (m) => { viewMode = m; if (blameData) paintBlame(activeSpanId, activeDec); },
  });

  const controls = h('div', { className: 'mx-tool-card' },
    h('div', { className: 'mx-tool-head' },
      h('div', { className: 'mx-tool-meta' }, h('label', { className: 'mx-field-label' }, 'Blame File'), select, modeSeg),
      statusEl,
    ),
  );

  container.replaceChildren(h('div', { className: 'mx-prov-view' },
    h('header', { className: 'mx-view-header' },
      h('div', { className: 'mx-view-head-left' },
        h('h1', { className: 'mx-title' }, 'Provenance'),
        h('div', { className: 'mx-small' }, 'Line-level AI vs human attribution, AST spans, and survival cost.'),
      ),
    ),
    treemapHost,
    controls,
    h('div', { className: 'mx-prov-split' }, mainHost, inspectorHost),
  ));

  const paintTreemap = () => {
    if (treemapData) renderTreemap(treemapHost, treemapData, blameData?.filePath, (f) => { void loadBlame(f); }, typeof ctx.invokeIpc === 'function' ? reconcileDisk : null, reconciling);
  };
  const jumpToLine = (spanId, dec, ln) => {
    viewMode = 'blame';
    modeSeg.querySelectorAll('button').forEach((b, idx) => b.setAttribute('aria-pressed', String(idx === 0)));
    paintBlame(spanId, dec);
    mainHost.querySelector(`[data-line="${ln}"]`)?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  };
  const paintBlame = (spanId, dec) => {
    activeSpanId = spanId; activeDec = dec || null;
    if (viewMode === 'summary') renderSpanSummary(mainHost, blameData, activeSpanId, paintBlame, jumpToLine);
    else renderGutter(mainHost, blameData, activeSpanId, paintBlame);
    renderInspector(inspectorHost, activeSpanId ? blameData.popovers?.[activeSpanId] : null, activeDec, ctx);
  };

  const doFetch = typeof ctx.authedFetch === 'function' ? ctx.authedFetch : fetch;
  const wsId = ctx?.state?.workspaceId ? String(ctx.state.workspaceId).trim() : '';
  const withWs = (base, extra = '') => {
    const parts = [extra, wsId ? `workspaceId=${encodeURIComponent(wsId)}` : ''].filter(Boolean);
    return parts.length ? `${base}?${parts.join('&')}` : base;
  };

  let blameSeq = 0;
  const loadBlame = async (filePath) => {
    const seq = ++blameSeq;
    try {
      const next = await fetchJson(withWs('/api/provenance/blame', filePath ? `filePath=${encodeURIComponent(filePath)}` : ''), doFetch);
      if (seq !== blameSeq) return;
      blameData = next;
      if (ctx.state) ctx.state.selectedFilePath = blameData.filePath;
      populateFileSelect(select, blameData, ctx.state?.workspaceFiles);
      const tracked = (blameData.decorations || []).filter((d) => d.spanId);
      statusEl.textContent = `${blameData.filePath} · ${tracked.length} spans · ${blameData.totalLines} lines`;
      paintTreemap();
      const first = tracked[0] || null;
      paintBlame(first?.spanId || null, first);
    } catch (err) {
      if (seq !== blameSeq) return;
      const msg = err instanceof Error ? err.message : String(err);
      statusEl.textContent = `Error: ${msg}`;
      ctx.showToast?.(`Failed to load blame: ${msg}`, 'error');
    }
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
      ctx.showToast?.(`Disk reconcile failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally { reconciling = false; paintTreemap(); }
  };

  select.addEventListener('change', () => { void loadBlame(select.value); });
  try {
    treemapData = await fetchJson(withWs('/api/provenance/treemap'), doFetch);
    await loadBlame(ctx.state?.selectedFilePath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    statusEl.textContent = `Error: ${msg}`;
    ctx.showToast?.(`Provenance load failed: ${msg}`, 'error');
  }
}
