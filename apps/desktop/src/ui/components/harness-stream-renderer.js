/** @fileoverview CSP-safe Markdown/diff renderer and live SSE + historical transcript trail controller. */
import { h } from './dom.js';
import { icon } from './icon.js';
import { providerToken } from './provider.js';
import { mxButton, mxEmptyState, mxProviderChip, mxStatus } from './mx-primitives.js';
import { renderSafeMarkdown } from './markdown-renderer.js';
import { createStepRow } from './harness-step-row.js';
import { applyStreamStatusEvent } from './harness-stream-status.helper.js';
import { formatApiError } from './error-formatter.js';
import { createStreamFrameScheduler, createThoughtPacer } from './stream-frame-scheduler.js';
import { renderChatAttachmentStrip } from './harness-composer-chips.js';
import { renderInlineMentionText } from './harness-composer-mentions.js';
import { buildSubAgentAckCard, isHandoffLinkedContent, isRedundantSubAgentSystemMsg, isSubAgentAckContent } from './harness-suback-card.js';
import { extractFileArgPath } from './harness-inspector-files.js';

export { renderSafeMarkdown };

const fmtStats = (cost, tok, extra) => (extra?.inputTokens || extra?.outputTokens
  ? `In ${Number(extra.inputTokens || 0).toLocaleString()} ($${Number(extra.inputCostUsd || 0).toFixed(4)}) · Out ${Number(extra.outputTokens || 0).toLocaleString()} ($${Number(extra.outputCostUsd || 0).toFixed(4)}) · ${Number(tok || 0).toLocaleString()} tok ($${Number(cost || 0).toFixed(4)})`
  : `$${Number(cost || 0).toFixed(4)} · ${Number(tok || 0).toLocaleString()} tok`);

function mkCopyBtn(getText, title = 'Copy message') {
  const b = mxButton({
    label: 'Copy',
    iconName: 'copy',
    variant: 'ghost',
    size: 'sm',
    title,
    onClick: () => {
      const txt = String(getText() || '').trim();
      if (!txt) return;
      void navigator.clipboard?.writeText(txt).then(() => {
        b.replaceChildren(icon('done', { size: 16 }), 'Copied');
        setTimeout(() => { if (b.isConnected) b.replaceChildren(icon('copy', { size: 16 }), 'Copy'); }, 1400);
      });
    },
  });
  return b;
}

const statusKey = (s) => (s === 'COMPLETED' ? 'done' : s === 'FAILED' || s === 'ABORTED' || s === 'PAUSED_GATE' || s === 'INTERRUPTED' ? 'failed' : 'streaming');

function createAssistantTurn(opts, trailOpts) {
  const provTok = providerToken(opts.provider || '');
  const turn = h('article', {
    className: 'harness-turn is-assistant',
    dataset: opts.turnId ? { turnId: String(opts.turnId) } : null,
    vars: provTok.cssVar ? { 'mx-spine': `var(${provTok.cssVar})` } : null,
  });

  const statusHost = h('span', null, mxStatus(statusKey(opts.status), { text: opts.status || 'STREAMING' }));
  const ckptEl = h('span', { className: 'mx-tag', hidden: !opts.checkpointId }, opts.checkpointId || '');
  const modelLabel = opts.resolvedModelId && opts.resolvedModelId !== opts.modelId
    ? `${opts.modelId || '-'} → ${opts.resolvedModelId}`
    : (opts.modelId || opts.provider || '-');
  const modelEl = h('span', { className: 'mx-inline-actions' }, mxProviderChip({ provider: opts.provider, modelId: opts.modelId }, { modelLabel }));
  const statsEl = h('span', { className: 'mx-meta-line mx-tabular' }, fmtStats(opts.costUsd, opts.tokens, opts));

  let textBuf = '';
  const meta = h('div', { className: 'harness-turn-meta' },
    h('div', { className: 'mx-tool-meta' }, h('span', { className: 'mx-tag' }, 'ASSISTANT'), modelEl, statusHost, ckptEl),
    h('div', { className: 'mx-tool-actions' }, statsEl, mkCopyBtn(() => textBuf, 'Copy response')),
  );

  const thoughtCount = h('span', { className: 'mx-meta-line' }, 'Reasoning');
  const thoughtSum = h('summary', null, h('span', null, 'Thought Process'), thoughtCount);
  const thoughtBody = h('div', { className: 'thought-acc-body' });
  const thoughtAcc = h('details', { className: 'thought-acc', open: Boolean(opts.openThought) || undefined, hidden: true }, thoughtSum, thoughtBody);
  const toolStack = h('div', { className: 'step-stack', hidden: true });
  const mdHost = h('div', null, opts.status === 'STREAMING' ? h('span', { className: 'mx-small' }, 'Waiting for model response...') : null);
  const errEl = h('div', { className: 'harness-error-box', hidden: true });
  turn.append(meta, thoughtAcc, toolStack, mdHost, errEl);

  let thoughtChars = 0, mdDirty = false, done = false, thoughtStartMs = 0, thoughtDoneLabel = '', userToggledThought = false, collapseTimer = 0;
  thoughtSum.addEventListener?.('click', () => { userToggledThought = true; if (collapseTimer) { clearTimeout(collapseTimer); collapseTimer = 0; } });
  const pacer = createThoughtPacer(), stepsByCall = new Map(), subStepsById = new Map(), approvalsById = new Map(), allSteps = [], pendingFiles = new Map();
  let lastPendingFile = null;

  const getStep = (callId, toolName, args) => {
    if (callId && stepsByCall.has(callId)) return stepsByCall.get(callId);
    const rev = [...allSteps].reverse().find((s) => !callId && s.running && s.toolName === (toolName || 'tool'));
    if (rev) return rev;
    toolStack.hidden = false;
    const step = createStepRow({ toolName, args, onOpenFile: trailOpts.onOpenFile });
    toolStack.append(step.el);
    if (callId) stepsByCall.set(callId, step);
    allSteps.push(step);
    return step;
  };
  const scheduleAutoCollapse = () => {
    if (userToggledThought || !done || pacer.hasPending() || thoughtChars === 0) return;
    if (!pacer.canPace) { thoughtAcc.open = false; return; }
    if (!collapseTimer) collapseTimer = setTimeout(() => { collapseTimer = 0; if (!userToggledThought && done) thoughtAcc.open = false; }, 1200);
  };

  let scheduler;
  const flushPending = (immediateThought = false) => {
    let changed = false;
    const chunk = pacer.takeNext(immediateThought);
    if (chunk) {
      if (!textBuf && thoughtChars === 0 && !done) mdHost.replaceChildren();
      thoughtAcc.hidden = false;
      if (!userToggledThought) thoughtAcc.open = true;
      thoughtBody.append(document.createTextNode(chunk));
      thoughtChars += chunk.length;
      if (typeof thoughtBody.scrollHeight === 'number') thoughtBody.scrollTop = thoughtBody.scrollHeight;
      thoughtCount.textContent = pacer.hasPending() ? `Thinking... · ${thoughtChars} chars` : (done || textBuf ? (thoughtDoneLabel || `${thoughtChars} chars`) : `Thinking... · ${thoughtChars} chars`);
      changed = true;
    }
    if (mdDirty) {
      mdDirty = false;
      if (thoughtChars > 0 && !thoughtDoneLabel && !pacer.hasPending()) {
        const secs = thoughtStartMs ? ((Date.now() - thoughtStartMs) / 1000).toFixed(1) : '';
        thoughtDoneLabel = secs ? `Thought ${secs}s · ${thoughtChars} chars` : `${thoughtChars} chars`;
        thoughtCount.textContent = thoughtDoneLabel;
      }
      mdHost.replaceChildren(textBuf ? renderSafeMarkdown(textBuf) : h('span'));
      changed = true;
    }
    if (pacer.hasPending()) scheduler.schedule();
    else if (done && thoughtChars > 0) {
      if (!thoughtDoneLabel) thoughtDoneLabel = thoughtStartMs ? `Thought ${((Date.now() - thoughtStartMs) / 1000).toFixed(1)}s · ${thoughtChars} chars` : `${thoughtChars} chars`;
      thoughtCount.textContent = thoughtDoneLabel;
      scheduleAutoCollapse();
    }
    if (changed) trailOpts.onStreamFrame?.();
  };
  scheduler = createStreamFrameScheduler(() => flushPending(false), 32);

  const appendThought = (chunk, immediate = false) => {
    if (!chunk) return;
    if (!thoughtStartMs) thoughtStartMs = Date.now();
    pacer.enqueue(chunk);
    if (immediate) flushPending(true); else scheduler.schedule();
  };
  const setMarkdown = (txt) => { textBuf = String(txt || ''); mdDirty = false; mdHost.replaceChildren(textBuf ? renderSafeMarkdown(textBuf) : h('span')); };

  const finalize = (fin = {}) => {
    done = true;
    flushPending(!pacer.canPace);
    const st = fin.status || 'COMPLETED';
    statusHost.replaceChildren(mxStatus(statusKey(st), { text: st }));
    if (fin.checkpointId) { ckptEl.textContent = fin.checkpointId; ckptEl.hidden = false; }
    if (fin.resolvedModelId && fin.resolvedModelId !== opts.modelId) {
      modelEl.replaceChildren(mxProviderChip({ provider: opts.provider, modelId: fin.resolvedModelId }, { modelLabel: `${opts.modelId || '-'} → ${fin.resolvedModelId}` }));
    }
    if (fin.costUsd !== undefined || fin.totalTokens !== undefined) statsEl.textContent = fmtStats(fin.costUsd, fin.totalTokens, fin);
    if (fin.reasoningText && thoughtChars === 0 && !pacer.hasPending()) appendThought(fin.reasoningText, true);
    if (!pacer.hasPending()) {
      if (thoughtChars === 0) thoughtAcc.hidden = true;
      else { thoughtCount.textContent = thoughtDoneLabel || `${thoughtChars} chars`; scheduleAutoCollapse(); }
    } else scheduler.schedule();
    if (fin.content && !textBuf) setMarkdown(fin.content);
    else if (!textBuf && !fin.content) mdHost.replaceChildren();

    const canRollback = (st === 'FAILED' || st === 'ABORTED') && (fin.checkpointId || opts.checkpointId) && trailOpts.onRollbackCheckpoint;
    if (fin.error || canRollback) {
      const nodes = [];
      if (fin.error) {
        const fmt = formatApiError(fin.error, { provider: opts.provider, modelId: opts.modelId });
        const detail = fin.errorDetail || fmt.detail;
        nodes.push(h('div', null, fmt.summary));
        if (detail) nodes.push(h('details', { className: 'thought-acc' }, h('summary', null, 'Technical details'), h('pre', { className: 'mx-swarm-preview' }, detail)));
      }
      if (canRollback) {
        const rb = mxButton({ label: 'Rollback Checkpoint', iconName: 'rollback', variant: 'danger', size: 'sm', onClick: () => { rb.disabled = true; void trailOpts.onRollbackCheckpoint(fin.checkpointId || opts.checkpointId); } });
        nodes.push(rb);
      }
      errEl.replaceChildren(...nodes);
      errEl.hidden = false;
    }
    const aborted = st === 'FAILED' || st === 'ABORTED';
    for (const s of allSteps) s.stop(aborted);
    for (const s of subStepsById.values()) s.stop?.(aborted);
  };

  const applyEvent = (evt, evtOpts) => {
    const p = evt?.payload || {}, t = evt?.eventType, tName = p.toolName || evt?.toolName;
    if (t === 'thought_delta') { appendThought(p.text); return done; }
    if (t === 'assistant_delta') { textBuf += String(p.text || ''); mdDirty = true; scheduler.schedule(); return done; }
    scheduler.flush();
    if (t === 'turn_started' && p.checkpointId) { ckptEl.textContent = p.checkpointId; ckptEl.hidden = false; }
    else if (t === 'tool_start') {
      getStep(p.callId, tName, p.arguments);
      const argFp = extractFileArgPath(tName, p.arguments ?? p.args);
      if (argFp) { const rec = { filePath: argFp, toolName: tName }; if (p.callId) pendingFiles.set(p.callId, rec); lastPendingFile = rec; }
    } else if (t === 'tool_diff') {
      getStep(p.callId, tName || 'edit_file').appendDiff(p.filePath, p.diffText);
      trailOpts.onStepEvent?.({ kind: 'file', filePath: p.filePath, diffText: p.diffText, toolName: tName });
    } else if (t === 'tool_result') {
      getStep(p.callId, tName).finish(p.ok !== false, p.output, p.editedFile);
      const pf = p.callId ? pendingFiles.get(p.callId) : lastPendingFile;
      if (p.callId) pendingFiles.delete(p.callId);
      if (pf === lastPendingFile) lastPendingFile = null;
      const fp = p.ok !== false ? (p.editedFile || pf?.filePath) : null;
      if (fp) trailOpts.onStepEvent?.({ kind: 'file', filePath: fp, toolName: tName || pf?.toolName });
    } else if (t === 'status') {
      applyStreamStatusEvent(p, { opts, trailOpts, toolStack, modelEl, approvalsById, subStepsById }, evtOpts);
    } else if (t === 'turn_completed' || t === 'turn_aborted' || t === 'turn_error') {
      if (!evtOpts?.isReplay) trailOpts.onStepEvent?.({ kind: 'browser_idle' });
      finalize({ status: p.status || (t === 'turn_aborted' ? 'ABORTED' : t === 'turn_error' ? 'FAILED' : 'COMPLETED'), content: p.content, reasoningText: p.reasoningText, costUsd: p.costUsd, totalTokens: p.totalTokens, inputTokens: p.inputTokens, outputTokens: p.outputTokens, inputCostUsd: p.inputCostUsd, outputCostUsd: p.outputCostUsd, resolvedModelId: p.resolvedModelId, checkpointId: p.checkpointId, error: p.error, errorDetail: p.errorDetail });
    }
    return done;
  };
  return { turn, appendThought, setMarkdown, applyEvent, finalize };
}

/** Creates a controller managing transcript rendering and live SSE turn streaming inside `trailEl`. */
export function createHarnessTrailController(trailEl, opts = {}) {
  const scrollBottom = (force = false) => { if (force || (opts.shouldAutoScroll ? opts.shouldAutoScroll() : true)) trailEl.scrollTop = trailEl.scrollHeight; opts.onTrailChange?.(); };
  const clearEmpty = () => trailEl.querySelector?.('.mx-empty')?.remove();
  const appendSubAgentAckCard = (text) => { clearEmpty(); trailEl.append(buildSubAgentAckCard(text, renderSafeMarkdown)); scrollBottom(true); };

  const appendUserTurn = (e) => {
    if (isSubAgentAckContent(e?.content)) { appendSubAgentAckCard(e.content); return; }
    clearEmpty();
    const revBtn = (e.id && opts.onRevertTurn) ? mxButton({
      label: 'Revert',
      iconName: 'rollback',
      variant: 'ghost',
      size: 'sm',
      title: 'Revert conversation and files to this turn',
      onClick: () => { void opts.onRevertTurn(e); },
    }) : null;
    if (revBtn) revBtn.classList?.add('harness-revert-btn');

    const turn = h('article', { className: 'harness-turn is-user', dataset: { turnId: e.id || '' } },
      h('div', { className: 'harness-turn-meta' },
        h('div', { className: 'mx-tool-meta' }, h('span', { className: 'mx-tag' }, 'USER'), h('span', { className: 'mx-meta-line' }, `${e.provider || '-'} / ${e.modelId || '-'}`)),
        h('div', { className: 'mx-tool-actions' }, mkCopyBtn(() => e.content || '', 'Copy prompt'), revBtn),
      ),
      h('div', { className: 'harness-user-body' }, renderInlineMentionText(e.content || '')),
      renderChatAttachmentStrip(e, opts.workspaceId),
    );
    trailEl.append(turn);
    scrollBottom(true);
  };

  const appendSystemCard = (text, status = 'SYSTEM') => {
    clearEmpty();
    trailEl.append(h('article', { className: 'harness-turn is-system' },
      h('div', { className: 'harness-turn-meta' },
        h('div', { className: 'mx-tool-meta' }, mxStatus(statusKey(status), { text: status }), h('span', { className: 'mx-meta-line' }, 'CONTROL PLANE')),
      ),
      renderSafeMarkdown(text),
    ));
    scrollBottom(true);
  };

  const renderTranscript = (entries, activeRunId) => {
    trailEl.replaceChildren();
    let streamingBlock = null;
    if (!entries?.length) {
      trailEl.append(mxEmptyState({ title: 'No turns yet', description: 'Enter a prompt below to start streaming.' }));
      opts.onTrailChange?.();
      return null;
    }
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e.role === 'user') appendUserTurn({ id: e.id || e.turnId, turnIndex: e.turnIndex, content: e.content, provider: e.provider, modelId: e.modelId, attachments: e.attachments, skills: e.skills, files: e.files, folders: e.folders, mcpTools: e.mcpTools, createdAt: e.createdAt });
      else if (e.role === 'system') {
        if (isHandoffLinkedContent(e.content)) appendSubAgentAckCard(e.content);
        else if (!isRedundantSubAgentSystemMsg(e.content, entries[i + 1])) appendSystemCard(e.content, e.status || 'SYSTEM');
      } else {
        const isLive = Boolean(activeRunId) && i === entries.length - 1 && e.status === 'STREAMING';
        const st = e.status === 'STREAMING' && !isLive ? 'INTERRUPTED' : (e.status || 'COMPLETED');
        const block = createAssistantTurn({ turnId: e.turnId || e.id, provider: e.provider, modelId: e.modelId, resolvedModelId: e.resolvedModelId, status: st, costUsd: e.costUsd, tokens: e.tokens ?? e.totalTokens ?? 0, inputTokens: e.inputTokens, outputTokens: e.outputTokens, inputCostUsd: e.inputCostUsd, outputCostUsd: e.outputCostUsd, checkpointId: e.checkpointId, openThought: isLive }, { ...opts, onStreamFrame: () => scrollBottom(false) });
        if (isLive) streamingBlock = { applyEvent(evt) { const f = block.applyEvent(evt); if (evt?.eventType !== 'thought_delta' && evt?.eventType !== 'assistant_delta') scrollBottom(false); return f; }, finalize(meta) { block.finalize(meta); scrollBottom(false); } };
        else {
          if (e.reasoningText) block.appendThought(e.reasoningText, true);
          for (const evt of e.events || []) if ((evt.eventType !== 'thought_delta' || !e.reasoningText) && (evt.eventType !== 'assistant_delta' || !e.content)) block.applyEvent(evt, { isReplay: true });
          const hasErrEvt = (e.events || []).some((ev) => ev.eventType === 'turn_error');
          const rawErr = st === 'FAILED' && !hasErrEvt && e.content && /HTTP \d{3}:|RESOURCE_EXHAUSTED|\{\s*"error"/i.test(e.content) ? e.content : undefined;
          if (e.content && !rawErr) block.setMarkdown(e.content);
          block.finalize({ status: st, content: rawErr ? '' : (e.content || (e.status === 'STREAMING' ? 'Turn interrupted before completion (no active stream).' : '')), costUsd: e.costUsd, totalTokens: e.tokens ?? e.totalTokens ?? 0, inputTokens: e.inputTokens, outputTokens: e.outputTokens, inputCostUsd: e.inputCostUsd, outputCostUsd: e.outputCostUsd, resolvedModelId: e.resolvedModelId, checkpointId: e.checkpointId, error: rawErr });
        }
        trailEl.append(block.turn);
      }
    }
    scrollBottom(true);
    return streamingBlock;
  };

  const beginStreamingTurn = (turnId, provider, modelId) => {
    clearEmpty();
    const autoFollow = opts.shouldAutoScroll ? opts.shouldAutoScroll() : true;
    const block = createAssistantTurn({ turnId, provider, modelId, status: 'STREAMING', costUsd: 0, tokens: 0, openThought: true }, { ...opts, onStreamFrame: () => scrollBottom(false) });
    trailEl.append(block.turn);
    scrollBottom(autoFollow);
    return { applyEvent(evt) { const f = block.applyEvent(evt); if (evt?.eventType !== 'thought_delta' && evt?.eventType !== 'assistant_delta') scrollBottom(false); return f; }, finalize(meta) { block.finalize(meta); scrollBottom(false); } };
  };
  return { renderTranscript, appendUserTurn, appendSystemCard, appendSubAgentAckCard, beginStreamingTurn };
}
