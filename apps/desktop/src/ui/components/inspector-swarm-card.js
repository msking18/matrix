/** @fileoverview Swarm session card renderer (badges, budget meter, workers, conflict banner, IPC feed, messaging). */
import { openSwarmArtifactModal } from './swarm-artifact-modal.js';

const STATUS_CLS = {
  RUNNING: 'badge badge-gold', WAITING: 'badge badge-gemini', PAUSED: 'badge badge-mistral',
  CONFLICT: 'badge badge-danger', COMPLETED: 'badge badge-openai', FAILED: 'badge badge-danger', ABORTED: 'badge',
};
const MSG_CLS = {
  blocker: 'badge badge-danger', contract: 'badge badge-gemini',
  handoff: 'badge badge-openai', question: 'badge badge-gold', status: 'badge',
};

export const mk = (tag, cls, text, props, css) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (props) for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('aria-') || k.startsWith('data-')) n.setAttribute(k, String(v));
    else n[k] = v;
  }
  if (css) Object.assign(n.style, css);
  return n;
};

/** Maps a Swarm session or worker status to a badge label and CSS class. */
export function formatSwarmStatusBadge(status) {
  const label = String(status || 'RUNNING').toUpperCase();
  return { label, cls: STATUS_CLS[label] || 'badge' };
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
  const row = mk('div', 'swarm-worker-row', null, { 'data-worker-id': w.id });
  const top = mk('div', 'swarm-row-top');
  const st = formatSwarmStatusBadge(w.status);
  const left = mk('div', 'swarm-row-left');
  left.append(mk('span', 'mono swarm-worker-name', `@${w.name}`), mk('span', 'badge badge-gemini', w.role || 'worker'));
  top.append(left, mk('span', st.cls, st.label, { 'data-worker-status': st.label }));

  const edCount = Array.isArray(w.editedFiles) ? w.editedFiles.length : 0;
  const stats = mk('div', 'mono muted swarm-worker-meta', `${Number(w.totalTokens || 0).toLocaleString()} tok · $${Number(w.costUsd || 0).toFixed(4)}${edCount > 0 ? ` · ${edCount} file(s)` : ''}`);
  row.append(top, stats);
  if (w.error) row.append(mk('div', 'swarm-worker-err', w.error));

  const acts = mk('div', 'inspector-sub-actions');
  const addBtn = (lbl, cls, action, fn) => {
    const b = mk('button', `btn btn-xs ${cls}`.trim(), lbl, { type: 'button', 'data-action': action, 'data-worker-id': w.id });
    b.addEventListener('click', () => { void runAct(ctx, b, fn); });
    acts.append(b);
  };
  if (['RUNNING', 'WAITING', 'QUEUED'].includes(st.label)) {
    addBtn('Pause', 'btn-ghost', 'pause-worker', async () => { await ctx.invokeIpc('swarm:pauseWorker', { swarmId: sessionId, workerId: w.id }); onRefresh?.(); });
  }
  if (st.label === 'PAUSED') {
    addBtn('Resume', 'btn-primary', 'resume-worker', async () => { await ctx.invokeIpc('swarm:resumeWorker', { swarmId: sessionId, workerId: w.id }); onRefresh?.(); });
  }
  if (['QUEUED', 'RUNNING', 'WAITING', 'PAUSED'].includes(st.label)) {
    addBtn('Cancel', 'btn-danger', 'cancel-worker', async () => { await ctx.invokeIpc('swarm:cancelWorker', { swarmId: sessionId, workerId: w.id }); onRefresh?.(); });
  }
  if (edCount > 0 || w.worktreePath || ['COMPLETED', 'FAILED', 'ABORTED'].includes(st.label)) {
    addBtn('Revert ↩', 'btn-ghost', 'revert-worker', async () => {
      const r = await ctx.invokeIpc('swarm:revertWorker', { swarmId: sessionId, workerId: w.id });
      ctx?.showToast?.(`Reverted ${r?.restoredFiles?.length ?? 0} file(s)`);
      onRefresh?.();
    });
  }
  if (w.outputArtifactId) {
    addBtn('View Output', 'btn-ghost', 'view-output', async () => {
      openSwarmArtifactModal({ ctx, artifactId: w.outputArtifactId, title: `@${w.name} Output` });
    });
  }
  if (acts.children.length > 0) row.append(acts);
  return row;
}

/** Renders a full Swarm card including budget, conflict banner, workers, IPC feed & human messaging. */
export function renderSwarmCard({ swarm, messages = [], ctx, onRefresh, expanded = true }) {
  const s = swarm?.session || {};
  const workers = Array.isArray(swarm?.workers) ? swarm.workers : [];
  const card = mk('details', 'swarm-card', null, { 'data-swarm-id': s.id, ...(expanded ? { open: true } : {}) });

  const head = mk('summary', 'swarm-row-top swarm-card-summary');
  const st = formatSwarmStatusBadge(s.status);
  const titleWrap = mk('div', 'swarm-row-left');
  titleWrap.append(mk('strong', 'swarm-title', s.title || s.id), mk('span', 'badge mono', s.isolationMode || 'shared'));
  const headRight = mk('div', 'swarm-row-left');
  headRight.append(mk('span', st.cls, st.label, { 'data-swarm-status': st.label }));
  if (st.label === 'RUNNING' || st.label === 'CONFLICT') {
    const cBtn = mk('button', 'btn btn-xs btn-danger', 'Cancel', { type: 'button', 'data-action': 'cancel-swarm' });
    cBtn.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); void runAct(ctx, cBtn, async () => { await ctx.invokeIpc('swarm:cancel', { swarmId: s.id }); onRefresh?.(); }); });
    headRight.append(cBtn);
  }
  head.append(titleWrap, headRight);
  const body = mk('div', 'swarm-card-body');
  card.append(head, body);

  if (st.label === 'CONFLICT') {
    const banner = mk('div', 'swarm-conflict-banner');
    const files = parseConflictFiles(s);
    banner.append(mk('div', 'mono swarm-conflict-title', `Merge Conflict (${files.length} file${files.length === 1 ? '' : 's'})`));
    if (files.length) banner.append(mk('div', 'mono muted swarm-conflict-files', files.join(', ')));
    const cActs = mk('div', 'inspector-sub-actions');
    const agBtn = mk('button', 'btn btn-xs btn-primary', 'Resolve w/ Agent', { type: 'button', 'data-action': 'resolve-agent' });
    const mnBtn = mk('button', 'btn btn-xs btn-ghost', 'Mark Manual', { type: 'button', 'data-action': 'resolve-manual' });
    agBtn.addEventListener('click', () => { void runAct(ctx, agBtn, async () => { await ctx.invokeIpc('swarm:resolveConflict', { swarmId: s.id, strategy: 'agent' }); onRefresh?.(); }); });
    mnBtn.addEventListener('click', () => { void runAct(ctx, mnBtn, async () => { await ctx.invokeIpc('swarm:resolveConflict', { swarmId: s.id, strategy: 'manual' }); onRefresh?.(); }); });
    cActs.append(agBtn, mnBtn);
    banner.append(cActs);
    body.append(banner);
  }

  const b = formatSwarmBudget(s);
  const bBox = mk('div', 'swarm-budget-box');
  bBox.append(mk('div', 'swarm-budget-labels mono', `${b.usdText} · ${b.tokText}`));
  const bar = mk('div', 'swarm-budget-bar');
  bar.append(mk('div', `swarm-budget-fill${b.pct >= 90 ? ' is-danger' : ''}`, null, null, { width: `${b.pct}%` }));
  bBox.append(bar);
  body.append(bBox);

  const wList = mk('div', 'swarm-worker-list');
  for (const w of workers) wList.append(buildWorkerRow(s.id, w, ctx, onRefresh));
  body.append(wList);

  if (messages.length > 0) {
    const feed = mk('div', 'swarm-msg-feed');
    for (const m of messages.slice(-12)) {
      const mr = mk('div', 'swarm-msg-row');
      const mh = mk('div', 'swarm-row-top');
      mh.append(mk('span', 'mono swarm-msg-route', `${m.fromName || m.fromAgentId} → ${m.toTarget}`), mk('span', MSG_CLS[m.kind] || 'badge', m.kind || 'status'));
      mr.append(mh, mk('div', 'swarm-msg-summary', m.summary || ''));
      if (Array.isArray(m.artifactIds) && m.artifactIds.length > 0) {
        const aRow = mk('div', 'inspector-sub-actions');
        for (const aid of m.artifactIds) {
          const ab = mk('button', 'btn btn-xs btn-ghost mono', `Artifact ${String(aid).slice(0, 8)}`, { type: 'button', 'data-action': 'open-msg-artifact' });
          ab.addEventListener('click', () => openSwarmArtifactModal({ ctx, artifactId: aid, title: `Artifact ${aid}` }));
          aRow.append(ab);
        }
        mr.append(aRow);
      }
      feed.append(mr);
    }
    body.append(feed);
  }

  if (workers.length > 0 && ['RUNNING', 'WAITING', 'PAUSED', 'CONFLICT'].includes(st.label)) {
    const form = mk('div', 'swarm-msg-form');
    const sel = mk('select', 'select mono', null, { 'data-role': 'msg-target', 'aria-label': 'Target worker' });
    for (const w of workers) sel.append(mk('option', null, `@${w.name}`, { value: w.name }));
    const inp = mk('input', 'input mono', null, { type: 'text', placeholder: 'Message worker...', 'data-role': 'msg-input' });
    const sendBtn = mk('button', 'btn btn-xs btn-primary', 'Send', { type: 'button', 'data-action': 'send-message' });
    sendBtn.addEventListener('click', () => {
      const text = inp.value.trim();
      const target = sel.value;
      if (!text || !target) return;
      void runAct(ctx, sendBtn, async () => {
        const r = await ctx.invokeIpc('swarm:sendMessage', { swarmId: s.id, workerNameOrId: target, text });
        inp.value = '';
        ctx?.showToast?.(r?.wokeWorker ? `Sent to @${target} (woke worker)` : `Sent to @${target}`);
        onRefresh?.();
      });
    });
    form.append(sel, inp, sendBtn);
    body.append(form);
  }
  return card;
}
