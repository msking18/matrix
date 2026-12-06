/** @fileoverview Unified 3-pane Swarm Mission Control component and full-viewport overlay launcher. */
import { mountModal } from './workspace-modals.js';
import { formatSwarmBudget, formatSwarmStatusBadge, mk } from './inspector-swarm-card.js';
import { subscribeSwarmEvents } from './inspector-swarm-panel.js';
import { renderSwarmBoardPane, renderSwarmRosterPane, renderSwarmWorkerPane } from './swarm-control-panes.js';

function parseConflictFiles(session) {
  if (!session?.mergeReportJson) return [];
  try {
    const p = JSON.parse(session.mergeReportJson);
    const list = p?.conflictFiles || p?.recommendedResolutionNode?.conflictFiles || p?.conflicts || [];
    return Array.isArray(list) ? list.map((c) => (typeof c === 'string' ? c : c?.filePath || '')).filter(Boolean) : [];
  } catch { return []; }
}

/** Mounts the 3-pane Swarm Mission Control into `container` (shared by overlay and Left-Rail perspective). */
export function mountSwarmMissionControl(container, { ctx, initialSwarmId, parentNodeId, showSwarmPicker = false, onClose } = {}) {
  let disposed = false, selectedSwarmId = initialSwarmId || null, selectedWorkerId = null, boardFilter = 'all';
  let draftTarget = '', draftText = '', seq = 0;

  const shell = mk('section', 'swarm-mc-shell');
  const head = mk('div', 'swarm-mc-head');
  const conflictStrip = mk('div', 'swarm-mc-conflict', null, null, { display: 'none' });
  const grid = mk('div', 'swarm-mc-grid');
  const rosterEl = mk('div', 'swarm-mc-pane');
  const boardEl = mk('div', 'swarm-mc-pane swarm-mc-pane-board');
  const workerEl = mk('div', 'swarm-mc-pane');
  grid.append(rosterEl, boardEl, workerEl);
  shell.append(head, conflictStrip, grid);
  container.replaceChildren(shell);

  const renderEmpty = (msg) => {
    const hl = mk('div', 'swarm-mc-head-left');
    hl.append(mk('h2', 'swarm-mc-title', 'Swarm Mission Control'));
    head.replaceChildren(hl);
    if (onClose) {
      const cBtn = mk('button', 'btn btn-xs btn-ghost', 'Close', { type: 'button', 'data-action': 'mc-close' });
      cBtn.addEventListener('click', onClose);
      head.append(cBtn);
    }
    conflictStrip.style.display = 'none';
    renderSwarmRosterPane(rosterEl, { swarms: [], workers: [], showSwarmPicker });
    renderSwarmBoardPane(boardEl, { session: null, workers: [], messages: [], ctx });
    renderSwarmWorkerPane(workerEl, { worker: null, ctx });
    if (msg) boardEl.querySelector('[data-role="board-feed"]')?.replaceChildren(mk('div', 'muted', msg, null, { fontSize: '12px', padding: '12px 6px' }));
  };

  let lastSwarms = [], lastDetail = null;
  const paint = () => {
    if (disposed || !lastDetail) return;
    const session = lastDetail.swarm?.session || {};
    const workers = Array.isArray(lastDetail.swarm?.workers) ? lastDetail.swarm?.workers : [];
    const messages = Array.isArray(lastDetail.messages) ? lastDetail.messages : [];
    if (!selectedWorkerId || !workers.some((w) => w.id === selectedWorkerId)) selectedWorkerId = workers[0]?.id || null;
    const selectedWorker = workers.find((w) => w.id === selectedWorkerId) || null;

    const st = formatSwarmStatusBadge(session.status);
    const b = formatSwarmBudget(session);
    const hl = mk('div', 'swarm-mc-head-left');
    hl.append(mk('h2', 'swarm-mc-title', session.title || session.id || 'Swarm'), mk('span', 'badge mono', session.isolationMode || 'shared'), mk('span', st.cls, st.label));
    const hr = mk('div', 'swarm-mc-head-right');
    const bWrap = mk('div', 'swarm-mc-budget mono');
    bWrap.append(mk('span', null, `${b.usdText} · ${b.tokText}`));
    const bar = mk('div', 'swarm-budget-bar');
    bar.append(mk('div', `swarm-budget-fill${b.pct >= 90 ? ' is-danger' : ''}`, null, null, { width: `${b.pct}%` }));
    bWrap.append(bar);
    hr.append(bWrap);
    if (st.label === 'RUNNING' || st.label === 'CONFLICT') {
      const cancelBtn = mk('button', 'btn btn-xs btn-danger', 'Cancel swarm', { type: 'button', 'data-action': 'mc-cancel-swarm' });
      cancelBtn.addEventListener('click', () => void ctx.invokeIpc('swarm:cancel', { swarmId: session.id }).then(() => refresh()).catch((e) => ctx?.showToast?.(e.message, 'error')));
      hr.append(cancelBtn);
    }
    if (onClose) {
      const closeBtn = mk('button', 'btn btn-xs btn-ghost', 'Close', { type: 'button', 'data-action': 'mc-close' });
      closeBtn.addEventListener('click', onClose);
      hr.append(closeBtn);
    }
    head.replaceChildren(hl, hr);

    if (st.label === 'CONFLICT') {
      const files = parseConflictFiles(session);
      const info = mk('div', 'swarm-mc-conflict-info');
      info.append(mk('div', 'swarm-mc-conflict-title', `Merge conflict across ${files.length || 1} file(s)`));
      if (files.length) info.append(mk('div', 'swarm-mc-conflict-files mono', files.join(', ')));
      const acts = mk('div', 'swarm-mc-conflict-acts');
      const ag = mk('button', 'btn btn-xs btn-primary', 'Resolve with agent', { type: 'button', 'data-action': 'mc-resolve-agent' });
      const mn = mk('button', 'btn btn-xs btn-ghost', 'Mark resolved', { type: 'button', 'data-action': 'mc-resolve-manual' });
      ag.addEventListener('click', () => void ctx.invokeIpc('swarm:resolveConflict', { swarmId: session.id, strategy: 'agent' }).then(() => refresh()).catch((e) => ctx?.showToast?.(e.message, 'error')));
      mn.addEventListener('click', () => void ctx.invokeIpc('swarm:resolveConflict', { swarmId: session.id, strategy: 'manual' }).then(() => refresh()).catch((e) => ctx?.showToast?.(e.message, 'error')));
      acts.append(ag, mn);
      conflictStrip.replaceChildren(info, acts);
      conflictStrip.style.display = 'flex';
    } else { conflictStrip.style.display = 'none'; }

    renderSwarmRosterPane(rosterEl, {
      swarms: lastSwarms, selectedSwarmId: session.id, workers, selectedWorkerId, showSwarmPicker,
      onSelectSwarm: (id) => { selectedSwarmId = id; selectedWorkerId = null; void refresh(); },
      onSelectWorker: (id) => { selectedWorkerId = id; paint(); },
    });
    renderSwarmBoardPane(boardEl, {
      session, workers, messages, filter: boardFilter, selectedWorker, draftTarget, draftText, ctx,
      onFilterChange: (f) => { boardFilter = f; paint(); },
      onDraftChange: (t, txt) => { draftTarget = t; draftText = txt; },
      onRefresh: () => void refresh(),
    });
    renderSwarmWorkerPane(workerEl, { session, worker: selectedWorker, ctx, onRefresh: () => void refresh() });
  };

  const refresh = async () => {
    const mySeq = ++seq;
    if (!ctx?.invokeIpc) { renderEmpty('IPC bridge unavailable.'); return; }
    try {
      const listRes = await ctx.invokeIpc('swarm:list', parentNodeId ? { parentNodeId } : {});
      if (disposed || mySeq !== seq) return;
      lastSwarms = Array.isArray(listRes?.swarms) ? listRes.swarms : [];
      if (!lastSwarms.length) { renderEmpty('No swarms running in this scope yet.'); return; }
      if (!selectedSwarmId || !lastSwarms.some((s) => s.session.id === selectedSwarmId)) selectedSwarmId = lastSwarms[0].session.id;
      const getRes = await ctx.invokeIpc('swarm:get', { swarmId: selectedSwarmId, messageLimit: 80 });
      if (disposed || mySeq !== seq) return;
      lastDetail = { swarm: getRes?.swarm || lastSwarms.find((s) => s.session.id === selectedSwarmId), messages: Array.isArray(getRes?.messages) ? getRes.messages : [] };
      paint();
    } catch { if (!disposed && mySeq === seq) renderEmpty('Failed to load swarm telemetry.'); }
  };

  const unsub = subscribeSwarmEvents({ workspaceId: ctx?.state?.workspaceId, hasSharedStream: Boolean(ctx?.state?.daemonSseActive), onEvent: () => { if (!disposed) void refresh(); } });
  renderEmpty('Loading swarm telemetry...');
  void refresh();
  return { dispose: () => { disposed = true; unsub(); } };
}

/** Opens the 3-pane Swarm Mission Control as an in-context full-viewport overlay inside `#modal-root`. */
export function openSwarmMissionControlOverlay({ ctx, swarmId, parentNodeId } = {}) {
  let ctrl = null;
  mountModal('Swarm Mission Control', false, (body, close) => {
    const dlg = body.closest?.('.modal-dialog');
    const bd = dlg?.parentElement;
    if (dlg) dlg.classList.add('swarm-overlay-dialog');
    if (bd) bd.classList.add('swarm-overlay-backdrop');
    const headEl = dlg?.querySelector?.('.modal-head');
    if (headEl) headEl.style.display = 'none';
    const cleanup = () => { ctrl?.dispose(); ctrl = null; window.removeEventListener?.('keydown', onEsc); };
    const onEsc = (ev) => { if (ev.key === 'Escape') cleanup(); };
    window.addEventListener?.('keydown', onEsc);
    bd?.addEventListener?.('click', (ev) => { if (ev.target === bd) cleanup(); });
    const wrap = mk('div', null, null, null, { flex: '1 1 auto', minHeight: '0', display: 'flex', flexDirection: 'column' });
    body.replaceChildren(wrap);
    ctrl = mountSwarmMissionControl(wrap, {
      ctx, initialSwarmId: swarmId, parentNodeId, showSwarmPicker: true,
      onClose: () => { cleanup(); close(); },
    });
  });
}
