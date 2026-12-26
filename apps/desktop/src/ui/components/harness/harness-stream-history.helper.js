/** @fileoverview Pending queued/steered message card builder for the harness transcript trail. */
import { h } from '../core/dom.js';
import { mxButton, mxStatus } from '../core/mx-primitives.js';

/** Renders an editable/deletable pending queued or steered message card inside `trailEl`. */
export function buildPendingMessageCard({ kind, itemId, prompt, queuePosition, onEdit, onDelete, renderSafeMarkdown, statusKey }) {
  let curPrompt = String(prompt || '');
  const statusLabel = kind === 'steered' ? 'STEERED' : 'QUEUED';
  const prefix = kind === 'steered' ? 'Steer queued (applies next step): ' : `Queued (#${queuePosition || 1}): `;
  const metaNote = h('span', { className: 'mx-meta-line' }, 'CONTROL PLANE · waiting for agent');
  const bodyHost = h('div', null, renderSafeMarkdown(`${prefix}${curPrompt}`));
  const actionsHost = h('div', { className: 'mx-tool-actions' });
  const card = h('article', { className: 'harness-turn is-system', dataset: { pendingKind: kind, pendingId: itemId || '' } },
    h('div', { className: 'harness-turn-meta' },
      h('div', { className: 'mx-tool-meta' }, mxStatus(statusKey(statusLabel), { text: statusLabel }), metaNote),
      actionsHost,
    ),
    bodyHost,
  );
  const markConsumed = () => {
    actionsHost.replaceChildren();
    metaNote.textContent = 'CONTROL PLANE · already read by agent';
  };
  const renderViewMode = () => {
    bodyHost.replaceChildren(renderSafeMarkdown(`${prefix}${curPrompt}`));
    if (!itemId) return;
    const editBtn = mxButton({ label: 'Edit', size: 'sm', variant: 'ghost', onClick: enterEditMode });
    const delBtn = mxButton({
      label: 'Delete', size: 'sm', variant: 'ghost',
      onClick: async () => {
        delBtn.disabled = true;
        const ok = await onDelete?.();
        if (ok) card.remove();
        else markConsumed();
      },
    });
    actionsHost.replaceChildren(editBtn, delBtn);
  };
  const enterEditMode = () => {
    const ta = h('textarea', { className: 'mx-textarea mx-mono', rows: 3, value: curPrompt });
    const saveBtn = mxButton({
      label: 'Save', size: 'sm', variant: 'primary',
      onClick: async () => {
        const next = ta.value.trim();
        if (!next) return;
        saveBtn.disabled = true;
        const ok = await onEdit?.(next);
        if (ok) { curPrompt = next; renderViewMode(); }
        else { renderViewMode(); markConsumed(); }
      },
    });
    const cancelBtn = mxButton({ label: 'Cancel', size: 'sm', variant: 'ghost', onClick: renderViewMode });
    bodyHost.replaceChildren(ta, h('div', { className: 'mx-inline-actions', style: 'margin-top:6px' }, saveBtn, cancelBtn));
    actionsHost.replaceChildren();
    ta.focus?.();
  };
  renderViewMode();
  return { card, markConsumed };
}

/** Renders a user turn card inside the harness transcript trail. */
export function buildUserTurnCard({ e, opts, mkCopyBtn, createTurnTimeEl, renderInlineMentionText, renderChatAttachmentStrip }) {
  const revBtn = (e.id && opts.onRevertTurn) ? mxButton({
    label: 'Revert',
    iconName: 'rollback',
    variant: 'ghost',
    size: 'sm',
    title: 'Revert conversation and files to this turn',
    onClick: () => { void opts.onRevertTurn(e); },
  }) : null;
  if (revBtn) revBtn.classList?.add('harness-revert-btn');

  return h('article', { className: 'harness-turn is-user', dataset: { turnId: e.id || '' } },
    h('div', { className: 'harness-turn-meta' },
      h('div', { className: 'mx-tool-meta' }, h('span', { className: 'mx-tag' }, 'USER')),
      h('div', { className: 'mx-tool-actions' }, createTurnTimeEl(e.createdAt), mkCopyBtn(() => e.content || '', 'Copy prompt'), revBtn),
    ),
    h('div', { className: 'harness-user-body' }, renderInlineMentionText(e.content || '')),
    renderChatAttachmentStrip(e, opts.workspaceId),
  );
}

/** Captures open `<details>` state (thought accordion, phase groups, nested step details) per turn. */
function captureOpenDetailsState(trailEl) {
  const snapshot = new Map();
  if (typeof trailEl?.querySelectorAll !== 'function') return snapshot;
  const turns = Array.from(trailEl.querySelectorAll('article.harness-turn'));
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    const key = turn.dataset?.turnId || String(i);
    const thoughtOpen = Boolean(turn.querySelector?.('details.thought-acc')?.open);
    const worklogOpen = Boolean(turn.querySelector?.('details.harness-worklog-acc')?.open);
    const openGroups = new Set();
    const openStepDetails = new Set();
    const groups = Array.from(turn.querySelectorAll?.('details.step-phase-group') || []);
    for (let gIdx = 0; gIdx < groups.length; gIdx++) {
      const grp = groups[gIdx];
      if (grp?.open) openGroups.add(gIdx);
      const nested = Array.from(grp?.querySelectorAll?.('details') || []);
      for (let dIdx = 0; dIdx < nested.length; dIdx++) {
        if (nested[dIdx]?.open) openStepDetails.add(`${gIdx}:${dIdx}`);
      }
    }
    if (thoughtOpen || worklogOpen || openGroups.size || openStepDetails.size) {
      snapshot.set(key, { thoughtOpen, worklogOpen, openGroups, openStepDetails });
    }
  }
  return snapshot;
}

/** Restores previously open `<details>` elements onto matching turns after a transcript re-render. */
function restoreOpenDetailsState(rootEl, snapshot) {
  if (!snapshot?.size || typeof rootEl?.querySelectorAll !== 'function') return;
  const turns = Array.from(rootEl.querySelectorAll('article.harness-turn'));
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    const key = turn.dataset?.turnId || String(i);
    const saved = snapshot.get(key);
    if (!saved) continue;
    if (saved.thoughtOpen) {
      const thought = turn.querySelector?.('details.thought-acc');
      if (thought) thought.open = true;
    }
    if (saved.worklogOpen) {
      const worklog = turn.querySelector?.('details.harness-worklog-acc');
      if (worklog) worklog.open = true;
    }
    const groups = Array.from(turn.querySelectorAll?.('details.step-phase-group') || []);
    for (let gIdx = 0; gIdx < groups.length; gIdx++) {
      const grp = groups[gIdx];
      if (saved.openGroups.has(gIdx) && grp) grp.open = true;
      const nested = Array.from(grp?.querySelectorAll?.('details') || []);
      for (let dIdx = 0; dIdx < nested.length; dIdx++) {
        if (saved.openStepDetails.has(`${gIdx}:${dIdx}`) && nested[dIdx]) nested[dIdx].open = true;
      }
    }
  }
}

/** Renders a full historical transcript list into `trailEl` and returns any active streaming handle. */
export function renderTranscriptIntoTrail({
  entries, activeRunId, renderOpts, trailEl, opts, mxEmptyState,
  appendUserTurn, appendSubAgentAckCard, appendSystemCard,
  isHandoffLinkedContent, isRedundantSubAgentSystemMsg, createAssistantTurn, scrollBottom,
}) {
  let streamingBlock = null;
  if (!entries?.length) {
    trailEl.replaceChildren(mxEmptyState({ title: 'No turns yet', description: 'Enter a prompt below to start streaming.' }));
    opts.onTrailChange?.();
    return null;
  }
  const preserveView = Boolean(renderOpts?.preserveViewState);
  const wasNearBottom = preserveView ? (opts.shouldAutoScroll ? Boolean(opts.shouldAutoScroll()) : true) : true;
  const prevScrollTop = preserveView && typeof trailEl.scrollTop === 'number' ? trailEl.scrollTop : 0;
  const openSnapshot = preserveView ? captureOpenDetailsState(trailEl) : null;
  const frag = typeof document !== 'undefined' && typeof document.createDocumentFragment === 'function' ? document.createDocumentFragment() : null;
  const host = frag || trailEl;
  if (!frag) trailEl.replaceChildren();
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.role === 'user') appendUserTurn({ id: e.id || e.turnId, turnIndex: e.turnIndex, content: e.content, provider: e.provider, modelId: e.modelId, attachments: e.attachments, skills: e.skills, files: e.files, folders: e.folders, mcpTools: e.mcpTools, createdAt: e.createdAt || e.timestamp }, host, true);
    else if (e.role === 'system') {
      if (isHandoffLinkedContent(e.content)) appendSubAgentAckCard(e.content, host, true);
      else if (!isRedundantSubAgentSystemMsg(e.content, entries[i + 1])) appendSystemCard(e.content, e.status || 'SYSTEM', host, true);
    } else {
      const isSseLive = Boolean(activeRunId) && i === entries.length - 1 && e.status === 'STREAMING';
      const isExternalLive = Boolean(renderOpts?.isExternalActive) && i === entries.length - 1 && e.status === 'STREAMING';
      const st = e.status === 'STREAMING' && !isSseLive && !isExternalLive ? 'INTERRUPTED' : (e.status || 'COMPLETED');
      const block = createAssistantTurn({ turnId: e.turnId || e.id, provider: e.provider, modelId: e.modelId, resolvedModelId: e.resolvedModelId, status: st, costUsd: e.costUsd, tokens: e.tokens ?? e.totalTokens ?? 0, inputTokens: e.inputTokens, outputTokens: e.outputTokens, inputCostUsd: e.inputCostUsd, outputCostUsd: e.outputCostUsd, checkpointId: e.checkpointId, createdAt: e.createdAt || e.timestamp, completedAt: e.completedAt, openThought: isSseLive || isExternalLive }, { ...opts, onStreamFrame: () => scrollBottom(false) });
      if (isSseLive) streamingBlock = { applyEvent(evt) { const f = block.applyEvent(evt); if (evt?.eventType !== 'thought_delta' && evt?.eventType !== 'assistant_delta') scrollBottom(false); return f; }, finalize(meta) { block.finalize(meta); scrollBottom(false); } };
      else {
        if (e.reasoningText) block.appendThought(e.reasoningText, true);
        for (const evt of e.events || []) if ((evt.eventType !== 'thought_delta' || !e.reasoningText) && (evt.eventType !== 'assistant_delta' || !e.content)) block.applyEvent(evt, { isReplay: true });
        const hasErrEvt = (e.events || []).some((ev) => ev.eventType === 'turn_error');
        const rawErr = st === 'FAILED' && !hasErrEvt && e.content && /HTTP \d{3}:|RESOURCE_EXHAUSTED|\{\s*"error"/i.test(e.content) ? e.content : undefined;
        if (e.content && !rawErr) block.setMarkdown(e.content);
        if (!isExternalLive) {
          block.finalize({ status: st, content: rawErr ? '' : (e.content || (e.status === 'STREAMING' ? 'Turn interrupted before completion (no active stream).' : '')), costUsd: e.costUsd, totalTokens: e.tokens ?? e.totalTokens ?? 0, inputTokens: e.inputTokens, outputTokens: e.outputTokens, inputCostUsd: e.inputCostUsd, outputCostUsd: e.outputCostUsd, resolvedModelId: e.resolvedModelId, checkpointId: e.checkpointId, completedAt: e.completedAt || e.createdAt || e.timestamp, isReplay: true, error: rawErr });
        }
      }
      host.append(block.turn);
    }
  }
  if (frag) trailEl.replaceChildren(frag);
  if (preserveView) {
    restoreOpenDetailsState(trailEl, openSnapshot);
    if (wasNearBottom) scrollBottom(true);
    else { trailEl.scrollTop = prevScrollTop; opts.onTrailChange?.(); }
  } else {
    scrollBottom(true);
  }
  return streamingBlock;
}
