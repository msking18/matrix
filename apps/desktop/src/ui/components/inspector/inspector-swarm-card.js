/** @fileoverview Swarm session card renderer (badges, budget bar, workers, conflict card, IPC feed, messaging). */
import { h } from '../core/dom.js';
import { mxButton, mxProviderChip, mxStatus, mxSurvivalBar } from '../core/mx-primitives.js';
import { createDecisionCard } from '../core/mx-decision-card.js';
import { openSwarmArtifactModal } from '../swarm/swarm-artifact-modal.js';

const STATE_MAP = {
  RUNNING: 'active',
  WAITING: 'waiting',
  PAUSED: 'paused',
  CONFLICT: 'conflict',
  COMPLETED: 'done',
  FAILED: 'failed',
  ABORTED: 'idle',
  QUEUED: 'waiting',
};

export const mk = (tag, cls, text, props) => h(tag, { className: cls || undefined, textContent: text != null ? String(text) : undefined, ...(props || {}) });

/** Maps a Swarm session or worker status to a badge label and state key. */
export function formatSwarmStatusBadge(status) {
  const label = String(status || 'RUNNING').toUpperCase();
  return { label, cls: 'mx-tag', stateKey: STATE_MAP[label] || 'idle' };
}

/** Computes USD and token budget utilization percentages and display strings. */
export function formatSwarmBudget(session = {}) {
  const spentUsd = Math.max(0, Number(session.spentUsd || 0));
  const budgetUsd = session.budgetUsd > 0 ? Number(session.budgetUsd) : null;
  const spentTokens = Math.max(0, Number(session.spentTokens || 0));
  const budgetTokens = session.budgetTokens > 0 ? Number(session.budgetTokens) : null;
  const usdPct = budgetUsd ? Math.min(100, Math.round((spentUsd / budgetUsd) * 100)) : 0;
  const tokensPct = budgetTokens ? Math.min(100, Math.round((spentTokens / budgetTokens) * 100)) : 0;
  const pct = Math.max(usdPct, tokensPct);
  const usdText = budgetUsd ? `$${spentUsd.toFixed(4)} / $${budgetUsd.toFixed(2)}` : `$${spentUsd.toFixed(4)}`;
  const tokText = budgetTokens ? `${spentTokens.toLocaleString()} / ${budgetTokens.toLocaleString()} tok` : `${spentTokens.toLocaleString()} tok`;
  return { hasBudget: Boolean(budgetUsd || budgetTokens), spentUsd, budgetUsd, spentTokens, budgetTokens, usdPct, tokensPct, pct, usdText, tokText };
}

function parseConflictFiles(session) {
  if (!session?.mergeReportJson) return [];
  try {
    const parsed = JSON.parse(session.mergeReportJson);
    const list = parsed?.conflictFiles || parsed?.recommendedResolutionNode?.conflictFiles || parsed?.conflicts || [];
    return Array.isArray(list)
      ? list.map((c) => (typeof c === 'string' ? c : c?.filePath || '')).filter(Boolean)
      : [];
  } catch { return []; }
}

const runAct = async (ctx, btn, fn) => {
  if (btn) btn.disabled = true;
  try { await fn(); } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
  finally { if (btn && btn.isConnected !== false) btn.disabled = false; }
};

function buildWorkerRow(sessionId, w, ctx, onRefresh) {
  const st = formatSwarmStatusBadge(w.status);
  const edCount = Array.isArray(w.editedFiles) ? w.editedFiles.length : 0;
  const acts = h('div', { className: 'mx-inline-actions' });
  const addBtn = (lbl, variant, action, fn, iconName = null) => {
    const b = mxButton({ label: lbl, variant, size: 'sm', iconName, onClick: () => { void runAct(ctx, b, fn); } });
    b.setAttribute('data-action', action);
    b.setAttribute('data-worker-id', w.id);
    acts.append(b);
  };
  if (['RUNNING', 'WAITING', 'QUEUED'].includes(st.label)) {
    addBtn('Pause', 'ghost', 'pause-worker', async () => { await ctx.invokeIpc('swarm:pauseWorker', { swarmId: sessionId, workerId: w.id }); onRefresh?.(); });
  }
  if (st.label === 'PAUSED') {
    addBtn('Resume', 'primary', 'resume-worker', async () => { await ctx.invokeIpc('swarm:resumeWorker', { swarmId: sessionId, workerId: w.id }); onRefresh?.(); });
  }
  if (['QUEUED', 'RUNNING', 'WAITING', 'PAUSED'].includes(st.label)) {
    addBtn('Cancel', 'danger', 'cancel-worker', async () => { await ctx.invokeIpc('swarm:cancelWorker', { swarmId: sessionId, workerId: w.id }); onRefresh?.(); });
  }
  if (edCount > 0 || w.worktreePath || ['COMPLETED', 'FAILED', 'ABORTED'].includes(st.label)) {
    addBtn('Revert', 'ghost', 'revert-worker', async () => {
      const r = await ctx.invokeIpc('swarm:revertWorker', { swarmId: sessionId, workerId: w.id });
      ctx?.showToast?.(`Reverted ${r?.restoredFiles?.length ?? 0} file(s)`);
      onRefresh?.();
    }, 'rollback');
  }
  if (w.outputArtifactId) {
    addBtn('View Output', 'ghost', 'view-output', async () => {
      openSwarmArtifactModal({ ctx, artifactId: w.outputArtifactId, title: `@${w.name} Output` });
    });
  }

  return h('div', { className: 'mx-tool-row', 'data-worker-id': w.id },
    h('div', { className: 'mx-tool-head' },
      h('div', { className: 'mx-tool-meta' },
        h('strong', { className: 'mx-mono' }, `@${w.name}`),
        w.provider ? mxProviderChip(w.provider, { showGateway: false, modelLabel: w.role || 'worker' }) : h('span', { className: 'mx-tag' }, w.role || 'worker'),
      ),
      mxStatus(st.stateKey, { text: st.label }),
    ),
    h('div', { className: 'mx-meta-line mx-tabular' }, `${Number(w.totalTokens || 0).toLocaleString()} tok · $${Number(w.costUsd || 0).toFixed(4)}${edCount > 0 ? ` · ${edCount} file(s)` : ''}`),
    w.error ? h('span', { className: 'mx-tag', dataset: { tone: 'danger' } }, w.error) : null,
    acts.children.length > 0 ? acts : null,
  );
}

/** Renders a full Swarm card including budget, conflict card, workers, IPC feed & human messaging. */
export function renderSwarmCard({ swarm, messages = [], ctx, onRefresh, expanded = true }) {
  const s = swarm?.session || {};
  const workers = Array.isArray(swarm?.workers) ? swarm.workers : [];
  const st = formatSwarmStatusBadge(s.status);
  const b = formatSwarmBudget(s);

  const cancelBtn = (st.label === 'RUNNING' || st.label === 'CONFLICT') ? mxButton({
    label: 'Cancel',
    variant: 'danger',
    size: 'sm',
    onClick: (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      void runAct(ctx, ev.currentTarget, async () => { await ctx.invokeIpc('swarm:cancel', { swarmId: s.id }); onRefresh?.(); });
    },
  }) : null;
  if (cancelBtn) cancelBtn.setAttribute('data-action', 'cancel-swarm');

  const conflictEl = st.label === 'CONFLICT' ? (() => {
    const files = parseConflictFiles(s);
    return createDecisionCard({
      title: `Merge Conflict (${files.length} file${files.length === 1 ? '' : 's'})`,
      detail: files.join(', '),
      tone: 'danger',
      actions: [
        { label: 'Resolve w/ Agent', primary: true, resolveText: false, onClick: () => ctx.invokeIpc('swarm:resolveConflict', { swarmId: s.id, strategy: 'agent' }).then(() => onRefresh?.()) },
        { label: 'Mark Manual', resolveText: false, onClick: () => ctx.invokeIpc('swarm:resolveConflict', { swarmId: s.id, strategy: 'manual' }).then(() => onRefresh?.()) },
      ],
    }).element;
  })() : null;

  const feed = messages.length > 0 ? h('div', { className: 'mx-tools-pane' }, messages.slice(-12).map((m) => {
    const msgSt = m.kind === 'blocker' ? 'failed' : m.kind === 'handoff' ? 'done' : 'waiting';
    return h('div', { className: 'mx-swarm-msg' },
      h('div', { className: 'mx-tool-head' },
        h('span', { className: 'mx-mono' }, `${m.fromName || m.fromAgentId} → ${m.toTarget}`),
        mxStatus(msgSt, { text: m.kind || 'status' }),
      ),
      h('div', { className: 'mx-small' }, m.summary || ''),
      Array.isArray(m.artifactIds) && m.artifactIds.length > 0 ? h('div', { className: 'mx-inline-actions' }, m.artifactIds.map((aid) =>
        mxButton({ label: `Artifact ${String(aid).slice(0, 8)}`, variant: 'ghost', size: 'sm', onClick: () => openSwarmArtifactModal({ ctx, artifactId: aid, title: `Artifact ${aid}` }) }),
      )) : null,
    );
  })) : null;

  const msgForm = (workers.length > 0 && ['RUNNING', 'WAITING', 'PAUSED', 'CONFLICT'].includes(st.label)) ? (() => {
    const sel = h('select', { className: 'mx-select mx-mono', 'data-role': 'msg-target', 'aria-label': 'Target worker' }, workers.map((w) => h('option', { value: w.name }, `@${w.name}`)));
    const inp = h('input', { className: 'mx-input mx-mono', type: 'text', placeholder: 'Message worker...', 'data-role': 'msg-input' });
    const sendBtn = mxButton({
      label: 'Send',
      variant: 'primary',
      size: 'sm',
      onClick: () => {
        const text = inp.value.trim(), target = sel.value;
        if (!text || !target) return;
        void runAct(ctx, sendBtn, async () => {
          const r = await ctx.invokeIpc('swarm:sendMessage', { swarmId: s.id, workerNameOrId: target, text });
          inp.value = '';
          ctx?.showToast?.(r?.wokeWorker ? `Sent to @${target} (woke worker)` : `Sent to @${target}`);
          onRefresh?.();
        });
      },
    });
    sendBtn.setAttribute('data-action', 'send-message');
    return h('div', { className: 'mx-swarm-compose' }, sel, inp, sendBtn);
  })() : null;

  return h('details', { className: 'mx-swarm-card', 'data-swarm-id': s.id, open: expanded ? true : undefined },
    h('summary', { className: 'mx-tool-head' },
      h('div', { className: 'mx-tool-meta' }, h('strong', null, s.title || s.id), h('span', { className: 'mx-tag' }, s.isolationMode || 'shared')),
      h('div', { className: 'mx-tool-actions' }, mxStatus(st.stateKey, { text: st.label }), cancelBtn),
    ),
    h('div', { className: 'mx-swarm-card-body' },
      conflictEl,
      h('div', { className: 'mx-meta-line mx-tabular' }, `${b.usdText} · ${b.tokText}`),
      b.hasBudget ? mxSurvivalBar({ pct: b.pct, providerInput: 'anthropic', label: `${b.pct}%` }) : null,
      workers.map((w) => buildWorkerRow(s.id, w, ctx, onRefresh)),
      feed,
      msgForm,
    ),
  );
}
