/** @fileoverview Pure pane renderers for the 3-pane Swarm Mission Control (Roster, Worker Detail, IPC Board). */
import { h } from '../core/dom.js';
import { renderSafeMarkdown } from '../core/markdown-renderer.js';
import { mxButton, mxEmptyState, mxProviderChip, mxStatus } from '../core/mx-primitives.js';
import { openSwarmArtifactModal } from './swarm-artifact-modal.js';
import { formatSwarmStatusBadge } from '../inspector/inspector-swarm-card.js';

const runAct = async (ctx, btn, fn) => {
  if (btn) btn.disabled = true;
  try { await fn(); } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
  finally { if (btn && btn.isConnected !== false) btn.disabled = false; }
};

/** Formats token totals compactly (`72.1k tok`, `1.25M tok`) so roster rows never wrap. */
export function formatCompactTokens(n) {
  const v = Math.max(0, Number(n || 0));
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2).replace(/\.00$/, '')}M tok`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1).replace(/\.0$/, '')}k tok`;
  return `${Math.round(v)} tok`;
}

/** Shortens `matrix/swarm-<uuid>-<worker>` branch names while keeping full text for tooltips. */
export function formatShortBranch(branch) {
  const raw = String(branch || '').trim();
  if (!raw) return '';
  const m = raw.match(/matrix\/swarm-[0-9a-f-]+-(w-[a-zA-Z0-9._-]+|[a-zA-Z0-9._-]+)$/i);
  return m?.[1] || (raw.length > 26 ? `…${raw.slice(-24)}` : raw);
}

/** Parses raw provider JSON errors into a readable headline and compact roster badge snippet. */
export function summarizeWorkerError(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  const httpMatch = text.match(/^([a-z0-9_-]+\s+HTTP\s+\d{3}):\s*([\s\S]+)$/i);
  const prefix = httpMatch ? httpMatch[1] : '';
  const body = httpMatch ? httpMatch[2].trim() : text;
  let parsedMsg = '';
  if (body.startsWith('{')) {
    try {
      const obj = JSON.parse(body);
      parsedMsg = String(obj?.error?.message || obj?.message || '').trim();
    } catch { /* fallback to raw text */ }
  }
  const headline = parsedMsg ? (prefix ? `${prefix} — ${parsedMsg}` : parsedMsg) : text;
  const shortCode = prefix ? prefix.replace(/^[a-z0-9_-]+\s+/i, '') : '';
  const hint = /credit|budget|402/i.test(headline)
    ? `${shortCode || 'Error'} · credits`
    : /rate|429/i.test(headline)
      ? `${shortCode || 'Error'} · rate limit`
      : headline.length > 42 ? `${headline.slice(0, 41)}…` : headline;
  return { headline, hint, raw: text, hasRaw: Boolean(parsedMsg) && text !== headline };
}

/** Left pane: compact 2-line worker cards grouped by live status. */
export function renderSwarmRosterPane(el, { workers = [], selectedWorkerId, onSelectWorker }) {
  const hdr = h('div', { className: 'mx-swarm-pane-hdr' },
    h('span', null, 'Workers'),
    h('span', { className: 'mx-tag mx-tabular' }, String(workers.length)),
  );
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
        const fileCount = Array.isArray(w.editedFiles) ? w.editedFiles.length : 0;
        const errInfo = summarizeWorkerError(w.error);
        const metaParts = [formatCompactTokens(w.totalTokens), `$${Number(w.costUsd || 0).toFixed(2)}`];
        if (fileCount > 0) metaParts.push(`${fileCount}f`);
        return h('button', {
          className: 'mx-swarm-roster-item',
          type: 'button',
          'data-roster-worker': w.id,
          dataset: { selected: String(w.id === selectedWorkerId) },
          onClick: () => onSelectWorker?.(w.id),
        },
          h('div', { className: 'mx-swarm-roster-top' },
            mxStatus(st.stateKey, { text: `@${w.name}` }),
            h('span', { className: 'mx-meta-line' }, w.role || 'worker'),
          ),
          h('div', { className: 'mx-swarm-roster-sub mx-meta-line mx-tabular' }, metaParts.join(' · ')),
          errInfo ? h('div', { className: 'mx-swarm-roster-err', title: errInfo.headline }, errInfo.hint) : null,
        );
      }),
    );
  }

  const scroll = h('div', { className: 'mx-swarm-scroll' },
    workers.length ? groupNodes : mxEmptyState({ title: 'No workers', description: 'No workers registered in this swarm.' }),
  );
  el.replaceChildren(hdr, scroll);
}

/** Center primary pane: worker controls, compact metadata bar, readable errors, file chips & rendered Markdown output. */
export function renderSwarmWorkerPane(el, { session, worker, ctx, onRefresh }) {
  if (!worker) {
    el.replaceChildren(
      h('div', { className: 'mx-swarm-pane-hdr' }, h('span', null, 'Worker Detail')),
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

  const shortBranch = formatShortBranch(worker.vcsBranch);
  const errInfo = summarizeWorkerError(worker.error);
  const outBox = h('div', { className: 'mx-swarm-output' },
    worker.outputArtifactId ? h('div', { className: 'mx-small' }, 'Loading output preview...') : h('div', { className: 'mx-small' }, 'No artifact output recorded yet.'),
  );

  const metaBar = h('div', { className: 'mx-swarm-meta-bar' },
    worker.provider
      ? mxProviderChip(worker.provider, { showGateway: false, modelLabel: `${worker.role || 'worker'} · ${worker.isolationMode || session?.isolationMode || 'shared'}` })
      : h('span', { className: 'mx-tag' }, `${worker.role || 'worker'} · ${worker.isolationMode || session?.isolationMode || 'shared'}`),
    shortBranch ? h('span', { className: 'mx-tag mx-mono', title: worker.vcsBranch }, shortBranch) : null,
    worker.taskId ? h('span', { className: 'mx-tag mx-mono' }, `task ${worker.taskId}`) : null,
    h('span', { className: 'mx-meta-line mx-tabular' }, `${Number(worker.totalTokens || 0).toLocaleString()} tok · $${Number(worker.costUsd || 0).toFixed(4)}`),
  );

  const errEl = errInfo ? h('div', { className: 'mx-swarm-error' },
    h('div', null, errInfo.headline),
    errInfo.hasRaw ? h('details', { className: 'mx-swarm-error-details' },
      h('summary', null, 'Raw error'),
      h('pre', { className: 'mx-swarm-preview' }, errInfo.raw),
    ) : null,
  ) : null;

  const filesEl = files.length > 0 ? h('div', { className: 'mx-field' },
    h('div', { className: 'mx-field-label' }, `Edited files (${files.length})`),
    h('div', { className: 'mx-swarm-files' }, files.map((fp) => h('span', { className: 'mx-tag mx-mono' }, fp))),
  ) : null;

  const hdr = h('div', { className: 'mx-swarm-pane-hdr' },
    h('div', { className: 'mx-tool-meta' }, h('strong', { className: 'mx-mono' }, `@${worker.name}`), mxStatus(st.stateKey, { text: st.label })),
    acts.children.length > 0 ? acts : null,
  );

  el.replaceChildren(
    hdr,
    h('div', { className: 'mx-swarm-scroll' },
      metaBar,
      errEl,
      filesEl,
      h('div', { className: 'mx-field mx-swarm-output-wrap' }, h('div', { className: 'mx-field-label' }, 'Output'), outBox),
    ),
  );

  if (worker.outputArtifactId && ctx?.invokeIpc) {
    void ctx.invokeIpc('swarm:getArtifact', { artifactId: worker.outputArtifactId, offset: 0, limit: 2400 }).then((res) => {
      if (outBox.isConnected === false || typeof document === 'undefined') return;
      if (res?.ok) {
        const md = renderSafeMarkdown(res.content || '(empty)');
        outBox.replaceChildren(md);
      } else {
        outBox.replaceChildren(h('div', { className: 'mx-small' }, 'Output unavailable.'));
      }
    }).catch(() => {
      if (outBox.isConnected !== false && typeof document !== 'undefined') outBox.replaceChildren(h('div', { className: 'mx-small' }, 'Failed to load output preview.'));
    });
  }
}

/** Right pane: filterable IPC Message Board + compact bottom human-to-worker composer. */
export function renderSwarmBoardPane(el, { session, workers = [], messages = [], filter = 'all', selectedWorker, draftTarget, draftText, ctx, onFilterChange, onDraftChange, onRefresh }) {
  const filters = h('div', { className: 'mx-seg', role: 'group', 'aria-label': 'Board filter' },
    [['all', 'All'], ['worker', 'Worker'], ['blockers', 'Blockers']].map(([id, lbl]) => h('button', {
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
    }) : h('div', { className: 'mx-swarm-board-empty mx-small' }, filter === 'all' ? 'No IPC messages yet. Workers post contract, question, and blocker envelopes here.' : 'No messages match the active filter.'),
  );

  const stUp = String(session?.status || '').toUpperCase();
  const compose = (workers.length > 0 && ['RUNNING', 'WAITING', 'PAUSED', 'CONFLICT'].includes(stUp)) ? (() => {
    const sel = h('select', { className: 'mx-select mx-mono', 'data-role': 'mc-msg-target', 'aria-label': 'Target worker' }, workers.map((w) => h('option', { value: w.name }, `@${w.name}`)));
    if (draftTarget && workers.some((w) => w.name === draftTarget)) sel.value = draftTarget;
    else if (selectedWorker?.name) sel.value = selectedWorker.name;
    const inp = h('input', { className: 'mx-input', type: 'text', placeholder: 'Message worker...', value: draftText || '', 'data-role': 'mc-msg-input' });
    sel.addEventListener('change', () => onDraftChange?.(sel.value, inp.value));
    inp.addEventListener('input', () => onDraftChange?.(sel.value, inp.value));
    const sendBtn = mxButton({ label: 'Send', variant: 'primary', size: 'sm', onClick: () => submit() });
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
