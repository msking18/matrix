/** @fileoverview Unified 3-pane Swarm Mission Control component and full-viewport drawer launcher. */
import { h } from '../core/dom.js';
import { mxButton, mxStatus, mxSurvivalBar } from '../core/mx-primitives.js';
import { openMxDrawer } from '../core/mx-overlays.js';
import { createDecisionCard } from '../core/mx-decision-card.js';
import { formatSwarmBudget, formatSwarmStatusBadge } from '../inspector/inspector-swarm-card.js';
import { subscribeSwarmEvents } from '../inspector/inspector-swarm-panel.js';
import { renderSwarmBoardPane, renderSwarmRosterPane, renderSwarmWorkerPane } from './swarm-control-panes.js';

function parseConflictFiles(session) {
  if (!session?.mergeReportJson) return [];
  try {
    const p = JSON.parse(session.mergeReportJson);
    const list = p?.conflictFiles || p?.recommendedResolutionNode?.conflictFiles || p?.conflicts || [];
    return Array.isArray(list) ? list.map((c) => (typeof c === 'string' ? c : c?.filePath || '')).filter(Boolean) : [];
  } catch { return []; }
}

/** Mounts the 3-pane Swarm Mission Control into `container` (shared by drawer and Left-Rail perspective). */
export function mountSwarmMissionControl(container, { ctx, initialSwarmId, parentNodeId, showSwarmPicker = false, onClose } = {}) {
  let disposed = false, selectedSwarmId = initialSwarmId || null, selectedWorkerId = null, boardFilter = 'all';
  let draftTarget = '', draftText = '', seq = 0;

  const head = h('div', { className: 'mx-swarm-head' });
  const conflictStrip = h('div', { hidden: true });
  const rosterEl = h('div', { className: 'mx-swarm-pane mx-swarm-pane--roster' });
  const workerEl = h('div', { className: 'mx-swarm-pane mx-swarm-pane--detail' });
  const boardEl = h('div', { className: 'mx-swarm-pane mx-swarm-pane--board' });
  const grid = h('div', { className: 'mx-swarm-grid' }, rosterEl, workerEl, boardEl);
  container.replaceChildren(h('section', { className: 'mx-swarm-shell' }, head, conflictStrip, grid));

  const renderEmpty = (msg) => {
    const closeBtn = onClose ? mxButton({ label: 'Close', variant: 'ghost', size: 'sm', onClick: onClose }) : null;
    if (closeBtn) closeBtn.setAttribute('data-action', 'mc-close');
    head.replaceChildren(...[h('h2', { className: 'mx-title' }, 'Swarm Mission Control'), closeBtn].filter(Boolean));
    conflictStrip.hidden = true;
    renderSwarmRosterPane(rosterEl, { workers: [] });
    renderSwarmWorkerPane(workerEl, { worker: null, ctx });
    renderSwarmBoardPane(boardEl, { session: null, workers: [], messages: [], ctx });
    if (msg) boardEl.querySelector?.('[data-role="board-feed"]')?.replaceChildren(h('div', { className: 'mx-small' }, msg));
  };

  let lastSwarms = [], lastDetail = null;
  const paint = () => {
    if (disposed || !lastDetail) return;
    const session = lastDetail.swarm?.session || {};
    const workers = Array.isArray(lastDetail.swarm?.workers) ? lastDetail.swarm.workers : [];
    const messages = Array.isArray(lastDetail.messages) ? lastDetail.messages : [];
    if (!selectedWorkerId || !workers.some((w) => w.id === selectedWorkerId)) selectedWorkerId = workers[0]?.id || null;
    const selectedWorker = workers.find((w) => w.id === selectedWorkerId) || null;

    const st = formatSwarmStatusBadge(session.status);
    const b = formatSwarmBudget(session);
    const picker = (showSwarmPicker && lastSwarms.length > 0) ? (() => {
      const sEl = h('select', {
        className: 'mx-select mx-mono mx-swarm-picker',
        'data-role': 'swarm-picker',
        'aria-label': 'Select swarm session',
        onChange: () => { selectedSwarmId = sEl.value; selectedWorkerId = null; void refresh(); },
      }, lastSwarms.map((s) => h('option', { value: s.session.id }, `${s.session.title || s.session.id} (${s.session.status})`)));
      sEl.value = session.id || lastSwarms[0]?.session?.id || '';
      return sEl;
    })() : null;

    const cancelBtn = (st.label === 'RUNNING' || st.label === 'CONFLICT') ? mxButton({
      label: 'Cancel swarm',
      variant: 'danger',
      size: 'sm',
      onClick: () => void ctx.invokeIpc('swarm:cancel', { swarmId: session.id }).then(() => refresh()).catch((e) => ctx?.showToast?.(e.message, 'error')),
    }) : null;
    if (cancelBtn) cancelBtn.setAttribute('data-action', 'mc-cancel-swarm');
    const closeBtn = onClose ? mxButton({ label: 'Close', variant: 'ghost', size: 'sm', onClick: onClose }) : null;
    if (closeBtn) closeBtn.setAttribute('data-action', 'mc-close');

    head.replaceChildren(
      h('div', { className: 'mx-tool-meta' }, ...[
        h('h2', { className: 'mx-title' }, session.title || session.id || 'Swarm'),
        picker,
        h('span', { className: 'mx-tag' }, session.isolationMode || 'shared'),
        mxStatus(st.stateKey, { text: st.label }),
      ].filter(Boolean)),
      h('div', { className: 'mx-tool-actions' }, ...[
        h('span', { className: 'mx-meta-line mx-tabular' }, `${b.usdText} · ${b.tokText}`),
        b.hasBudget ? mxSurvivalBar({ pct: b.pct, providerInput: 'anthropic', label: `${b.pct}%` }) : null,
        cancelBtn,
        closeBtn,
      ].filter(Boolean)),
    );

    if (st.label === 'CONFLICT') {
      const files = parseConflictFiles(session);
      const dc = createDecisionCard({
        title: `Merge conflict across ${files.length || 1} file(s)`,
        detail: files.join(', '),
        tone: 'danger',
        actions: [
          { label: 'Resolve with agent', primary: true, resolveText: false, onClick: () => ctx.invokeIpc('swarm:resolveConflict', { swarmId: session.id, strategy: 'agent' }).then(() => refresh()).catch((e) => ctx?.showToast?.(e.message, 'error')) },
          { label: 'Mark resolved', resolveText: false, onClick: () => ctx.invokeIpc('swarm:resolveConflict', { swarmId: session.id, strategy: 'manual' }).then(() => refresh()).catch((e) => ctx?.showToast?.(e.message, 'error')) },
        ],
      });
      const btns = dc.element.querySelectorAll('button');
      if (btns[0]) btns[0].setAttribute('data-action', 'mc-resolve-agent');
      if (btns[1]) btns[1].setAttribute('data-action', 'mc-resolve-manual');
      conflictStrip.replaceChildren(dc.element);
      conflictStrip.hidden = false;
    } else {
      conflictStrip.hidden = true;
    }

    renderSwarmRosterPane(rosterEl, {
      workers, selectedWorkerId,
      onSelectWorker: (id) => { selectedWorkerId = id; paint(); },
    });
    renderSwarmWorkerPane(workerEl, { session, worker: selectedWorker, ctx, onRefresh: () => void refresh() });
    renderSwarmBoardPane(boardEl, {
      session, workers, messages, filter: boardFilter, selectedWorker, draftTarget, draftText, ctx,
      onFilterChange: (f) => { boardFilter = f; paint(); },
      onDraftChange: (t, txt) => { draftTarget = t; draftText = txt; },
      onRefresh: () => void refresh(),
    });
  };

  let lastSnapshotKey = '';
  let refreshTimer = null;
  const refresh = async () => {
    const mySeq = ++seq;
    if (!ctx?.invokeIpc) { renderEmpty('IPC bridge unavailable.'); return; }
    try {
      const listRes = await ctx.invokeIpc('swarm:list', parentNodeId ? { parentNodeId } : {});
      if (disposed || mySeq !== seq) return;
      lastSwarms = Array.isArray(listRes?.swarms) ? listRes.swarms : [];
      if (!lastSwarms.length) { lastSnapshotKey = ''; renderEmpty('No swarms running in this scope yet.'); return; }
      if (!selectedSwarmId || !lastSwarms.some((s) => s.session.id === selectedSwarmId)) selectedSwarmId = lastSwarms[0].session.id;
      const getRes = await ctx.invokeIpc('swarm:get', { swarmId: selectedSwarmId, messageLimit: 80 });
      if (disposed || mySeq !== seq) return;
      lastDetail = { swarm: getRes?.swarm || lastSwarms.find((s) => s.session.id === selectedSwarmId), messages: Array.isArray(getRes?.messages) ? getRes.messages : [] };
      const nextKey = JSON.stringify({ swarms: lastSwarms, detail: lastDetail, selectedSwarmId, selectedWorkerId, boardFilter });
      if (nextKey === lastSnapshotKey) return;
      lastSnapshotKey = nextKey;
      paint();
    } catch { if (!disposed && mySeq === seq) renderEmpty('Failed to load swarm telemetry.'); }
  };
  const scheduleRefresh = () => {
    if (disposed || refreshTimer) return;
    refreshTimer = setTimeout(() => { refreshTimer = null; if (!disposed) void refresh(); }, 150);
  };

  const unsub = subscribeSwarmEvents({ workspaceId: ctx?.state?.workspaceId, hasSharedStream: Boolean(ctx?.state?.daemonSseActive), onEvent: () => scheduleRefresh() });
  renderEmpty('Loading swarm telemetry...');
  void refresh();
  return { dispose: () => { disposed = true; if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; } unsub(); } };
}

/** Opens the 3-pane Swarm Mission Control inside a wide centered overlay dialog (single close button). */
export function openSwarmMissionControlOverlay({ ctx, swarmId, parentNodeId } = {}) {
  let ctrl = null;
  openMxDrawer({
    title: 'Swarm Mission Control',
    wide: true,
    backdropClass: 'swarm-overlay-backdrop',
    dialogClass: 'modal-dialog swarm-overlay-dialog',
    onClose: () => { ctrl?.dispose(); ctrl = null; },
    renderBody: (body) => {
      ctrl = mountSwarmMissionControl(body, {
        ctx,
        initialSwarmId: swarmId,
        parentNodeId,
        showSwarmPicker: true,
      });
    },
  });
  const drawerClose = document.getElementById('modal-root')?.querySelector('[aria-label="Close drawer"]');
  if (drawerClose) drawerClose.setAttribute('data-action', 'mc-close');
}
