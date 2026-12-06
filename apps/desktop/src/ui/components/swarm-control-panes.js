/** @fileoverview Pure pane renderers for the 3-pane Swarm Mission Control (Roster, IPC Board, Worker Inspector). */
import { openSwarmArtifactModal } from './swarm-artifact-modal.js';
import { formatSwarmStatusBadge, mk } from './inspector-swarm-card.js';

const dotCls = (st) => `swarm-dot is-${String(st || 'running').toLowerCase()}`;
const runAct = async (ctx, btn, fn) => {
  if (btn) btn.disabled = true;
  try { await fn(); } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
  finally { if (btn && btn.isConnected !== false) btn.disabled = false; }
};

/** Left pane: optional workspace swarm switcher + workers grouped by live status. */
export function renderSwarmRosterPane(el, { swarms = [], selectedSwarmId, workers = [], selectedWorkerId, showSwarmPicker, onSelectSwarm, onSelectWorker }) {
  const frag = document.createDocumentFragment();
  const hdr = mk('div', 'swarm-mc-pane-hdr');
  hdr.append(mk('span', null, 'Workers'), mk('span', 'swarm-roster-meta mono', `${workers.length}`));
  frag.append(hdr);

  const scroll = mk('div', 'swarm-mc-scroll');
  if (showSwarmPicker && swarms.length > 0) {
    const pick = mk('select', 'select mono', null, { 'data-role': 'swarm-picker', 'aria-label': 'Select swarm session' }, { width: '100%', fontSize: '11.5px', flexShrink: '0' });
    for (const s of swarms) pick.append(mk('option', null, `${s.session.title || s.session.id} (${s.session.status})`, { value: s.session.id }));
    pick.value = selectedSwarmId || swarms[0]?.session?.id || '';
    pick.addEventListener('change', () => onSelectSwarm?.(pick.value));
    scroll.append(pick);
  }

  const groups = [
    ['Active', (w) => ['RUNNING', 'QUEUED'].includes(String(w.status).toUpperCase())],
    ['Waiting', (w) => String(w.status).toUpperCase() === 'WAITING'],
    ['Needs attention', (w) => ['PAUSED', 'FAILED', 'ABORTED'].includes(String(w.status).toUpperCase())],
    ['Completed', (w) => String(w.status).toUpperCase() === 'COMPLETED'],
  ];
  for (const [label, pred] of groups) {
    const items = workers.filter(pred);
    if (!items.length) continue;
    const grp = mk('div', 'swarm-roster-group');
    grp.append(mk('div', 'swarm-roster-label', label));
    for (const w of items) {
      const btn = mk('button', `swarm-roster-item${w.id === selectedWorkerId ? ' is-selected' : ''}`, null, { type: 'button', 'data-roster-worker': w.id });
      const left = mk('div', 'swarm-roster-item-main');
      left.append(mk('span', dotCls(w.status)), mk('span', 'swarm-roster-name mono', `@${w.name}`));
      const right = mk('span', 'swarm-roster-meta mono', `${Number(w.totalTokens || 0).toLocaleString()} tok`);
      btn.append(left, right);
      btn.addEventListener('click', () => onSelectWorker?.(w.id));
      grp.append(btn);
    }
    scroll.append(grp);
  }
  if (!workers.length) scroll.append(mk('div', 'muted', 'No workers registered in this swarm.', null, { fontSize: '12px', padding: '8px 4px' }));
  frag.append(scroll);
  el.replaceChildren(frag);
}

/** Center pane: filterable IPC Message Board + bottom human-to-worker composer. */
export function renderSwarmBoardPane(el, { session, workers = [], messages = [], filter = 'all', selectedWorker, draftTarget, draftText, ctx, onFilterChange, onDraftChange, onRefresh }) {
  const hdr = mk('div', 'swarm-mc-pane-hdr');
  hdr.append(mk('span', null, 'IPC Message Board'));
  const filters = mk('div', 'swarm-board-filters');
  for (const [id, lbl] of [['all', 'All'], ['worker', 'Selected worker'], ['blockers', 'Blockers']]) {
    const b = mk('button', `btn btn-xs ${filter === id ? 'btn-primary' : 'btn-ghost'}`, lbl, { type: 'button', 'data-board-filter': id });
    b.addEventListener('click', () => onFilterChange?.(id));
    filters.append(b);
  }
  hdr.append(filters);

  const visible = messages.filter((m) => {
    if (filter === 'blockers') return m.kind === 'blocker';
    if (filter === 'worker' && selectedWorker) {
      const wName = selectedWorker.name, wId = selectedWorker.id;
      return m.fromAgentId === wId || m.fromName === wName || m.toTarget === `@${wName}` || m.toTarget === wId || (selectedWorker.taskId && m.taskId === selectedWorker.taskId);
    }
    return true;
  });

  const scroll = mk('div', 'swarm-mc-scroll', null, { 'data-role': 'board-feed' });
  if (!visible.length) {
    scroll.append(mk('div', 'muted', filter === 'all' ? 'No IPC messages yet. Workers post contract, question, and blocker envelopes here.' : 'No messages match the active filter.', null, { fontSize: '12px', padding: '12px 6px' }));
  }
  for (const m of visible) {
    const item = mk('div', 'swarm-msg-item');
    const mh = mk('div', 'swarm-msg-item-head');
    const st = formatSwarmStatusBadge(m.kind === 'blocker' ? 'FAILED' : m.kind === 'handoff' ? 'COMPLETED' : 'WAITING');
    mh.append(mk('span', 'mono swarm-msg-route', `${m.fromName || m.fromAgentId} → ${m.toTarget}`), mk('span', st.cls, m.kind || 'status'));
    item.append(mh, mk('div', 'swarm-msg-item-body', m.summary || ''));
    if (Array.isArray(m.artifactIds) && m.artifactIds.length > 0) {
      const row = mk('div', 'inspector-sub-actions');
      for (const aid of m.artifactIds) {
        const ab = mk('button', 'btn btn-xs btn-ghost mono', `Artifact ${String(aid).slice(0, 8)}`, { type: 'button', 'data-action': 'open-msg-artifact' });
        ab.addEventListener('click', () => openSwarmArtifactModal({ ctx, artifactId: aid, title: `Artifact ${aid}` }));
        row.append(ab);
      }
      item.append(row);
    }
    scroll.append(item);
  }

  const parts = [hdr, scroll];
  const stUp = String(session?.status || '').toUpperCase();
  if (workers.length > 0 && ['RUNNING', 'WAITING', 'PAUSED', 'CONFLICT'].includes(stUp)) {
    const compose = mk('div', 'swarm-board-compose');
    const sel = mk('select', 'select mono', null, { 'data-role': 'mc-msg-target', 'aria-label': 'Target worker' });
    for (const w of workers) sel.append(mk('option', null, `@${w.name}`, { value: w.name }));
    if (draftTarget && workers.some((w) => w.name === draftTarget)) sel.value = draftTarget;
    else if (selectedWorker?.name) sel.value = selectedWorker.name;
    const inp = mk('input', 'input', null, { type: 'text', placeholder: 'Send guidance to worker...', value: draftText || '', 'data-role': 'mc-msg-input' });
    sel.addEventListener('change', () => onDraftChange?.(sel.value, inp.value));
    inp.addEventListener('input', () => onDraftChange?.(sel.value, inp.value));
    const sendBtn = mk('button', 'btn btn-xs btn-primary', 'Send message', { type: 'button', 'data-action': 'mc-send-message' });
    const submit = () => {
      const text = inp.value.trim(), target = sel.value;
      if (!text || !target) return;
      void runAct(ctx, sendBtn, async () => {
        const r = await ctx.invokeIpc('swarm:sendMessage', { swarmId: session.id, workerNameOrId: target, text });
        inp.value = ''; onDraftChange?.(target, '');
        ctx?.showToast?.(r?.wokeWorker ? `Sent to @${target} (woke worker)` : `Sent to @${target}`);
        onRefresh?.();
      });
    };
    inp.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); submit(); } });
    sendBtn.addEventListener('click', submit);
    compose.append(sel, inp, sendBtn);
    parts.push(compose);
  }
  el.replaceChildren(...parts);
}

/** Right pane: selected worker controls, worktree/files metadata, and inline lossless output preview. */
export function renderSwarmWorkerPane(el, { session, worker, ctx, onRefresh }) {
  const hdr = mk('div', 'swarm-mc-pane-hdr');
  if (!worker) {
    hdr.append(mk('span', null, 'Worker Inspector'));
    el.replaceChildren(hdr, mk('div', 'muted', 'Select a worker from the roster to inspect its controls and output.', null, { fontSize: '12px', padding: '14px 12px' }));
    return;
  }
  const st = formatSwarmStatusBadge(worker.status);
  hdr.append(mk('span', 'mono', `@${worker.name}`), mk('span', st.cls, st.label));

  const scroll = mk('div', 'swarm-mc-scroll');
  const meta = mk('div', 'swarm-insp-section');
  meta.append(
    mk('div', 'swarm-insp-label', 'Role & execution'),
    mk('div', 'mono', `${worker.role || 'worker'} · ${worker.isolationMode || session?.isolationMode || 'shared'}${worker.vcsBranch ? ` · ${worker.vcsBranch}` : ''}`, null, { fontSize: '11.5px' }),
    mk('div', 'swarm-roster-meta mono', `${Number(worker.totalTokens || 0).toLocaleString()} tok · $${Number(worker.costUsd || 0).toFixed(4)}${worker.taskId ? ` · task ${worker.taskId}` : ''}`),
  );
  if (worker.error) meta.append(mk('div', 'swarm-worker-err', worker.error));

  const acts = mk('div', 'inspector-sub-actions');
  const addBtn = (lbl, cls, action, fn) => {
    const b = mk('button', `btn btn-xs ${cls}`.trim(), lbl, { type: 'button', 'data-action': action });
    b.addEventListener('click', () => void runAct(ctx, b, fn));
    acts.append(b);
  };
  if (['RUNNING', 'WAITING', 'QUEUED'].includes(st.label)) addBtn('Pause', 'btn-ghost', 'mc-pause-worker', async () => { await ctx.invokeIpc('swarm:pauseWorker', { swarmId: session.id, workerId: worker.id }); onRefresh?.(); });
  if (st.label === 'PAUSED') addBtn('Resume', 'btn-primary', 'mc-resume-worker', async () => { await ctx.invokeIpc('swarm:resumeWorker', { swarmId: session.id, workerId: worker.id }); onRefresh?.(); });
  if (['QUEUED', 'RUNNING', 'WAITING', 'PAUSED'].includes(st.label)) addBtn('Cancel', 'btn-danger', 'mc-cancel-worker', async () => { await ctx.invokeIpc('swarm:cancelWorker', { swarmId: session.id, workerId: worker.id }); onRefresh?.(); });
  const files = Array.isArray(worker.editedFiles) ? worker.editedFiles : [];
  if (files.length > 0 || worker.worktreePath || ['COMPLETED', 'FAILED', 'ABORTED'].includes(st.label)) {
    addBtn('Revert edits', 'btn-ghost', 'mc-revert-worker', async () => { const r = await ctx.invokeIpc('swarm:revertWorker', { swarmId: session.id, workerId: worker.id }); ctx?.showToast?.(`Reverted ${r?.restoredFiles?.length ?? 0} file(s)`); onRefresh?.(); });
  }
  if (worker.outputArtifactId) addBtn('Full output', 'btn-primary', 'mc-view-output', async () => openSwarmArtifactModal({ ctx, artifactId: worker.outputArtifactId, title: `@${worker.name} Output` }));
  if (acts.children.length > 0) meta.append(acts);
  scroll.append(meta);

  if (files.length > 0) {
    const fSec = mk('div', 'swarm-insp-section');
    fSec.append(mk('div', 'swarm-insp-label', `Edited files (${files.length})`));
    for (const fp of files) fSec.append(mk('div', 'mono', fp, null, { fontSize: '11px', color: 'var(--text-secondary)', wordBreak: 'break-all' }));
    scroll.append(fSec);
  }

  const outSec = mk('div', 'swarm-insp-section');
  outSec.append(mk('div', 'swarm-insp-label', 'Output preview'));
  const pre = mk('pre', 'swarm-insp-preview mono', worker.outputArtifactId ? 'Loading output preview...' : 'No artifact output recorded yet.');
  outSec.append(pre);
  scroll.append(outSec);
  el.replaceChildren(hdr, scroll);

  if (worker.outputArtifactId && ctx?.invokeIpc) {
    void ctx.invokeIpc('swarm:getArtifact', { artifactId: worker.outputArtifactId, offset: 0, limit: 1500 }).then((res) => {
      if (pre.isConnected !== false) pre.textContent = res?.ok ? (res.content || '(empty)') : 'Output unavailable.';
    }).catch(() => { if (pre.isConnected !== false) pre.textContent = 'Failed to load output preview.'; });
  }
}
