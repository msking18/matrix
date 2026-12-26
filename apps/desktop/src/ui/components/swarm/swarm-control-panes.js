/** @fileoverview Pure pane renderers for the 3-pane Swarm Mission Control (Roster, IPC Board, Worker Inspector). */
import { h } from '../core/dom.js';
import { mxButton, mxEmptyState, mxProviderChip, mxStatus } from '../core/mx-primitives.js';
import { openSwarmArtifactModal } from './swarm-artifact-modal.js';
import { formatSwarmStatusBadge } from '../inspector/inspector-swarm-card.js';

const runAct = async (ctx, btn, fn) => {
  if (btn) btn.disabled = true;
  try { await fn(); } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
  finally { if (btn && btn.isConnected !== false) btn.disabled = false; }
};

/** Left pane: optional workspace swarm switcher + workers grouped by live status. */
export function renderSwarmRosterPane(el, { swarms = [], selectedSwarmId, workers = [], selectedWorkerId, showSwarmPicker, onSelectSwarm, onSelectWorker }) {
  const hdr = h('div', { className: 'mx-swarm-pane-hdr' },
    h('span', null, 'Workers'),
    h('span', { className: 'mx-tag mx-tabular' }, String(workers.length)),
  );

  const pick = (showSwarmPicker && swarms.length > 0) ? (() => {
    const sEl = h('select', {
      className: 'mx-select mx-mono',
      'data-role': 'swarm-picker',
      'aria-label': 'Select swarm session',
      onChange: () => onSelectSwarm?.(sEl.value),
    }, swarms.map((s) => h('option', { value: s.session.id }, `${s.session.title || s.session.id} (${s.session.status})`)));
    sEl.value = selectedSwarmId || swarms[0]?.session?.id || '';
    return sEl;
  })() : null;

  const groups = [
    ['Active', (w) => ['RUNNING', 'QUEUED'].includes(String(w.status).toUpperCase())],
    ['Waiting', (w) => String(w.status).toUpperCase() === 'WAITING'],
    ['Needs attention', (w) => ['PAUSED', 'FAILED', 'ABORTED'].includes(String(w.status).toUpperCase())],
    ['Completed', (w) => String(w.status).toUpperCase() === 'COMPLETED'],
  ];

  const groupNodes = [];
  for (const [label, pred] of groups) {
    const items = workers.filter(pred);
    if (!items.length) continue;
    groupNodes.push(
      h('div', { className: 'mx-field-label' }, label),
      items.map((w) => {
        const st = formatSwarmStatusBadge(w.status);
        return h('button', {
          className: 'mx-swarm-roster-item',
          type: 'button',
          'data-roster-worker': w.id,
          dataset: { selected: String(w.id === selectedWorkerId) },
          onClick: () => onSelectWorker?.(w.id),
        },
          h('div', { className: 'mx-tool-meta' },
            mxStatus(st.stateKey, { text: `@${w.name}` }),
          ),
          h('span', { className: 'mx-meta-line mx-tabular' }, `${Number(w.totalTokens || 0).toLocaleString()} tok`),
        );
      }),
    );
  }

  const scroll = h('div', { className: 'mx-swarm-scroll' },
    pick,
    workers.length ? groupNodes : mxEmptyState({ title: 'No workers', description: 'No workers registered in this swarm.' }),
  );
  el.replaceChildren(hdr, scroll);
}

/** Center pane: filterable IPC Message Board + bottom human-to-worker composer. */
export function renderSwarmBoardPane(el, { session, workers = [], messages = [], filter = 'all', selectedWorker, draftTarget, draftText, ctx, onFilterChange, onDraftChange, onRefresh }) {
  const filters = h('div', { className: 'mx-seg', role: 'group', 'aria-label': 'Board filter' },
    [['all', 'All'], ['worker', 'Selected worker'], ['blockers', 'Blockers']].map(([id, lbl]) => h('button', {
      className: 'mx-seg-btn',
      type: 'button',
      'data-board-filter': id,
      'aria-pressed': String(filter === id),
      textContent: lbl,
      onClick: () => onFilterChange?.(id),
    })),
  );

  const hdr = h('div', { className: 'mx-swarm-pane-hdr' }, h('span', null, 'IPC Message Board'), filters);

  const visible = messages.filter((m) => {
    if (filter === 'blockers') return m.kind === 'blocker';
    if (filter === 'worker' && selectedWorker) {
      const wName = selectedWorker.name, wId = selectedWorker.id;
      return m.fromAgentId === wId || m.fromName === wName || m.toTarget === `@${wName}` || m.toTarget === wId || (selectedWorker.taskId && m.taskId === selectedWorker.taskId);
    }
    return true;
  });

  const scroll = h('div', { className: 'mx-swarm-scroll', 'data-role': 'board-feed' },
    visible.length ? visible.map((m) => {
      const msgSt = m.kind === 'blocker' ? 'failed' : m.kind === 'handoff' ? 'done' : 'waiting';
      return h('div', { className: 'mx-swarm-msg' },
        h('div', { className: 'mx-tool-head' },
          h('span', { className: 'mx-mono' }, `${m.fromName || m.fromAgentId} → ${m.toTarget}`),
          mxStatus(msgSt, { text: m.kind || 'status' }),
        ),
        h('div', { className: 'mx-small' }, m.summary || ''),
        Array.isArray(m.artifactIds) && m.artifactIds.length > 0 ? h('div', { className: 'mx-inline-actions' }, m.artifactIds.map((aid) => {
          const ab = mxButton({ label: `Artifact ${String(aid).slice(0, 8)}`, variant: 'ghost', size: 'sm', onClick: () => openSwarmArtifactModal({ ctx, artifactId: aid, title: `Artifact ${aid}` }) });
          ab.setAttribute('data-action', 'open-msg-artifact');
          return ab;
        })) : null,
      );
    }) : h('div', { className: 'mx-small' }, filter === 'all' ? 'No IPC messages yet. Workers post contract, question, and blocker envelopes here.' : 'No messages match the active filter.'),
  );

  const stUp = String(session?.status || '').toUpperCase();
  const compose = (workers.length > 0 && ['RUNNING', 'WAITING', 'PAUSED', 'CONFLICT'].includes(stUp)) ? (() => {
    const sel = h('select', { className: 'mx-select mx-mono', 'data-role': 'mc-msg-target', 'aria-label': 'Target worker' }, workers.map((w) => h('option', { value: w.name }, `@${w.name}`)));
    if (draftTarget && workers.some((w) => w.name === draftTarget)) sel.value = draftTarget;
    else if (selectedWorker?.name) sel.value = selectedWorker.name;
    const inp = h('input', { className: 'mx-input', type: 'text', placeholder: 'Send guidance to worker...', value: draftText || '', 'data-role': 'mc-msg-input' });
    sel.addEventListener('change', () => onDraftChange?.(sel.value, inp.value));
    inp.addEventListener('input', () => onDraftChange?.(sel.value, inp.value));
    const sendBtn = mxButton({ label: 'Send message', variant: 'primary', size: 'sm', onClick: () => submit() });
    sendBtn.setAttribute('data-action', 'mc-send-message');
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
    return h('div', { className: 'mx-swarm-compose' }, sel, inp, sendBtn);
  })() : null;

  el.replaceChildren(...[hdr, scroll, compose].filter(Boolean));
}

/** Right pane: selected worker controls, worktree/files metadata, and inline lossless output preview. */
export function renderSwarmWorkerPane(el, { session, worker, ctx, onRefresh }) {
  if (!worker) {
    el.replaceChildren(
      h('div', { className: 'mx-swarm-pane-hdr' }, h('span', null, 'Worker Inspector')),
      mxEmptyState({ title: 'No worker selected', description: 'Select a worker from the roster to inspect its controls and output.' }),
    );
    return;
  }

  const st = formatSwarmStatusBadge(worker.status);
  const acts = h('div', { className: 'mx-inline-actions' });
  const addBtn = (lbl, variant, action, fn, iconName = null) => {
    const b = mxButton({ label: lbl, variant, size: 'sm', iconName, onClick: () => void runAct(ctx, b, fn) });
    b.setAttribute('data-action', action);
    acts.append(b);
  };
  if (['RUNNING', 'WAITING', 'QUEUED'].includes(st.label)) addBtn('Pause', 'ghost', 'mc-pause-worker', async () => { await ctx.invokeIpc('swarm:pauseWorker', { swarmId: session.id, workerId: worker.id }); onRefresh?.(); });
  if (st.label === 'PAUSED') addBtn('Resume', 'primary', 'mc-resume-worker', async () => { await ctx.invokeIpc('swarm:resumeWorker', { swarmId: session.id, workerId: worker.id }); onRefresh?.(); });
  if (['QUEUED', 'RUNNING', 'WAITING', 'PAUSED'].includes(st.label)) addBtn('Cancel', 'danger', 'mc-cancel-worker', async () => { await ctx.invokeIpc('swarm:cancelWorker', { swarmId: session.id, workerId: worker.id }); onRefresh?.(); });
  const files = Array.isArray(worker.editedFiles) ? worker.editedFiles : [];
  if (files.length > 0 || worker.worktreePath || ['COMPLETED', 'FAILED', 'ABORTED'].includes(st.label)) {
    addBtn('Revert edits', 'ghost', 'mc-revert-worker', async () => { const r = await ctx.invokeIpc('swarm:revertWorker', { swarmId: session.id, workerId: worker.id }); ctx?.showToast?.(`Reverted ${r?.restoredFiles?.length ?? 0} file(s)`); onRefresh?.(); }, 'rollback');
  }
  if (worker.outputArtifactId) addBtn('Full output', 'primary', 'mc-view-output', async () => openSwarmArtifactModal({ ctx, artifactId: worker.outputArtifactId, title: `@${worker.name} Output` }));

  const pre = h('pre', { className: 'mx-swarm-preview' }, worker.outputArtifactId ? 'Loading output preview...' : 'No artifact output recorded yet.');
  const scroll = h('div', { className: 'mx-swarm-scroll' },
    h('div', { className: 'mx-field' },
      h('div', { className: 'mx-field-label' }, 'Role & execution'),
      worker.provider ? mxProviderChip(worker.provider, { showGateway: false, modelLabel: `${worker.role || 'worker'} · ${worker.isolationMode || session?.isolationMode || 'shared'}` }) : h('span', { className: 'mx-mono' }, `${worker.role || 'worker'} · ${worker.isolationMode || session?.isolationMode || 'shared'}${worker.vcsBranch ? ` · ${worker.vcsBranch}` : ''}`),
      h('div', { className: 'mx-meta-line mx-tabular' }, `${Number(worker.totalTokens || 0).toLocaleString()} tok · $${Number(worker.costUsd || 0).toFixed(4)}${worker.taskId ? ` · task ${worker.taskId}` : ''}`),
      worker.error ? h('div', { className: 'mx-swarm-error' }, worker.error) : null,
      acts.children.length > 0 ? acts : null,
    ),
    files.length > 0 ? h('div', { className: 'mx-field' },
      h('div', { className: 'mx-field-label' }, `Edited files (${files.length})`),
      files.map((fp) => h('div', { className: 'mx-meta-line' }, fp)),
    ) : null,
    h('div', { className: 'mx-field' }, h('div', { className: 'mx-field-label' }, 'Output preview'), pre),
  );

  el.replaceChildren(
    h('div', { className: 'mx-swarm-pane-hdr' }, h('span', { className: 'mx-mono' }, `@${worker.name}`), mxStatus(st.stateKey, { text: st.label })),
    scroll,
  );

  if (worker.outputArtifactId && ctx?.invokeIpc) {
    void ctx.invokeIpc('swarm:getArtifact', { artifactId: worker.outputArtifactId, offset: 0, limit: 1500 }).then((res) => {
      if (pre.isConnected !== false) pre.textContent = res?.ok ? (res.content || '(empty)') : 'Output unavailable.';
    }).catch(() => { if (pre.isConnected !== false) pre.textContent = 'Failed to load output preview.'; });
  }
}
