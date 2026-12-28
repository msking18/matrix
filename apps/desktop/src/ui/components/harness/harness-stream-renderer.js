/** @fileoverview CSP-safe Markdown/diff renderer and live SSE + historical transcript trail controller. */
import { h } from '../core/dom.js';
import { providerToken } from '../core/provider.js';
import { mxButton, mxEmptyState, mxProviderChip, mxStatus } from '../core/mx-primitives.js';
import { renderSafeMarkdown } from '../core/markdown-renderer.js';
import { createIncrementalMarkdownRenderer } from './harness-markdown-stream.helper.js';
import { createStepRow } from './harness-step-row.js';
import { createStepGroupManager } from './harness-step-group.js';
import { buildTurnSummaryBar, createTurnFileTracker, fmtTurnStats as fmtStats, mkCopyBtn as mkCopyBtnBase } from './harness-turn-summary-bar.js';
import { collapseTurnWorklog, createTurnWorkTimer } from './harness-turn-worklog.helper.js';
import { applyStreamStatusEvent } from './harness-stream-status.helper.js';
import { formatApiError } from '../core/error-formatter.js';
import { createStreamFrameScheduler, createThoughtPacer } from '../core/stream-frame-scheduler.js';
import { renderChatAttachmentStrip } from './harness-composer-chips.js';
import { renderInlineMentionText } from './harness-composer-mentions.js';
import { buildSubAgentAckCard, isHandoffLinkedContent, isRedundantSubAgentSystemMsg, isSubAgentAckContent } from './harness-suback-card.js';
import { extractFileArgPath } from '../inspector/harness-inspector-files.js';
import { createTurnTimeEl, updateTurnTimeEl } from './turn-timestamp.helper.js';
import { buildPendingMessageCard, buildUserTurnCard, renderTranscriptIntoTrail } from './harness-stream-history.helper.js';

export { renderSafeMarkdown };
const mkCopyBtn = (getText, title) => mkCopyBtnBase(getText, title, mxButton);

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
  const statsEl = h('span', { className: 'mx-meta-line mx-tabular harness-turn-stats' }, fmtStats(opts.costUsd, opts.tokens, opts));
  const timeEl = createTurnTimeEl(opts.completedAt || opts.createdAt);
  const workTimer = createTurnWorkTimer({ createdAt: opts.createdAt, completedAt: opts.completedAt, isStreaming: opts.status === 'STREAMING' });

  let textBuf = '';
  const meta = h('div', { className: 'harness-turn-meta' },
    h('div', { className: 'mx-tool-meta' }, h('span', { className: 'mx-tag' }, 'ASSISTANT'), modelEl, statusHost, ckptEl),
    h('div', { className: 'mx-tool-actions harness-turn-telemetry' }, h('div', { className: 'harness-telemetry-pills' }, workTimer.el, statsEl, timeEl), mkCopyBtn(() => textBuf, 'Copy response')),
  );

  const thoughtCount = h('span', { className: 'mx-meta-line' }, 'Reasoning');
  const thoughtSum = h('summary', null, h('span', null, 'Thought Process'), thoughtCount);
  const thoughtTextNode = document.createTextNode('');
  const thoughtBody = h('div', { className: 'thought-acc-body' }, thoughtTextNode);
  const thoughtAcc = h('details', { className: 'thought-acc', open: Boolean(opts.openThought) || undefined, hidden: true }, thoughtSum, thoughtBody);
  const toolStack = h('div', { className: 'step-stack', hidden: true });
  const mdHost = h('div', null, opts.status === 'STREAMING' ? h('span', { className: 'mx-small' }, 'Waiting for model response...') : null);
  const summarySlot = h('div', { hidden: true });
  const errEl = h('div', { className: 'harness-error-box', hidden: true });
  turn.append(meta, thoughtAcc, toolStack, mdHost, summarySlot, errEl);

  let thoughtChars = 0, mdDirty = false, done = false, hasPlaceholder = opts.status === 'STREAMING', thoughtStartMs = 0, thoughtDoneLabel = '', userToggledThought = false, collapseTimer = 0;
  thoughtSum.addEventListener?.('click', () => { userToggledThought = true; if (collapseTimer) { clearTimeout(collapseTimer); collapseTimer = 0; } });
  const pacer = createThoughtPacer(), stepsByCall = new Map(), subStepsById = new Map(), approvalsById = new Map(), allSteps = [], pendingFiles = new Map(), fileTouches = createTurnFileTracker();
  const mdOpts = () => ({ onOpenFile: trailOpts.onOpenFile, onOpenUrl: trailOpts.onOpenUrl, fileTouches });
  let lastPendingFile = null;
  const incMd = createIncrementalMarkdownRenderer(mdHost, (txt) => renderSafeMarkdown(txt, mdOpts()));
  const renderIncrementalMarkdown = incMd.render;
  const resetMdCache = incMd.reset;

  const isVerboseThinking = () => (opts.thinkingVerbosity ?? trailOpts.getThinkingVerbosity?.() ?? 'concise') === 'verbose';
  const stepGroups = createStepGroupManager(toolStack, { renderMarkdown: (txt) => renderSafeMarkdown(txt, mdOpts()), isVerbose: isVerboseThinking });
  const getStep = (callId, toolName, args, source) => {
    if (callId && stepsByCall.has(callId)) return stepsByCall.get(callId);
    const rev = [...allSteps].reverse().find((s) => !callId && s.running && s.toolName === (toolName || 'tool'));
    if (rev) return rev;
    const step = createStepRow({ toolName, args, source, onOpenFile: trailOpts.onOpenFile, onOpenTerminal: trailOpts.onOpenTerminal });
    stepGroups.addStep(step.el, toolName);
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
      if (hasPlaceholder) { hasPlaceholder = false; mdHost.replaceChildren(); }
      if (isVerboseThinking()) {
        thoughtAcc.hidden = false;
        if (!userToggledThought) thoughtAcc.open = true;
      } else {
        thoughtAcc.hidden = true;
      }
      if (typeof thoughtTextNode.appendData === 'function') thoughtTextNode.appendData(chunk);
      else thoughtTextNode.textContent = `${thoughtTextNode.textContent || ''}${chunk}`;
      thoughtChars += chunk.length;
      if (!immediateThought && thoughtAcc.open && typeof thoughtBody.scrollHeight === 'number') thoughtBody.scrollTop = thoughtBody.scrollHeight;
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
      if (hasPlaceholder) { hasPlaceholder = false; mdHost.replaceChildren(); }
      renderIncrementalMarkdown(textBuf);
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
  scheduler = createStreamFrameScheduler(() => flushPending(false), () => Math.min(120, 32 + Math.floor((textBuf.length - incMd.getCommittedLength()) / 80)));

  const appendThought = (chunk, immediate = false) => {
    if (!chunk) return;
    if (!thoughtStartMs) thoughtStartMs = Date.now();
    pacer.enqueue(chunk);
    if (immediate) flushPending(true); else scheduler.schedule();
  };
  const setMarkdown = (txt) => { hasPlaceholder = false; textBuf = String(txt || ''); mdDirty = false; resetMdCache(); mdHost.replaceChildren(textBuf ? renderSafeMarkdown(textBuf, mdOpts()) : h('span')); };

  const finalize = (fin = {}) => {
    done = true;
    flushPending(!pacer.canPace);
    const st = fin.status || 'COMPLETED';
    statusHost.replaceChildren(mxStatus(statusKey(st), { text: st }));
    if (fin.checkpointId) { ckptEl.textContent = fin.checkpointId; ckptEl.hidden = false; }
    if (fin.resolvedModelId && fin.resolvedModelId !== opts.modelId) {
      const roleTags = Array.from(modelEl.children || []).filter((c) => c.dataset?.roleTag);
      modelEl.replaceChildren(mxProviderChip({ provider: opts.provider, modelId: fin.resolvedModelId }, { modelLabel: `${opts.modelId || '-'} → ${fin.resolvedModelId}` }), ...roleTags);
    }
    if (fin.costUsd !== undefined || fin.totalTokens !== undefined) statsEl.textContent = fmtStats(fin.costUsd, fin.totalTokens, fin);
    const ts = fin.completedAt || opts.completedAt || opts.createdAt || (fin.isReplay ? '' : new Date().toISOString()); if (ts) updateTurnTimeEl(timeEl, ts);
    const durationMs = workTimer.finish(fin.completedAt || opts.completedAt, Boolean(fin.isReplay));
    if (fin.reasoningText && thoughtChars === 0 && !pacer.hasPending()) appendThought(fin.reasoningText, true);
    if (!pacer.hasPending()) {
      if (thoughtChars === 0 || !isVerboseThinking()) thoughtAcc.hidden = true;
      else { thoughtCount.textContent = thoughtDoneLabel || `${thoughtChars} chars`; scheduleAutoCollapse(); }
    } else scheduler.schedule();
    if (fin.content && !textBuf) setMarkdown(fin.content);
    else if (!textBuf && !fin.content) { hasPlaceholder = false; mdHost.replaceChildren(); }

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
    stepGroups.finalizeAll(aborted);
    if (aborted) for (const s of subStepsById.values()) s.stop?.(true);
    const bar = buildTurnSummaryBar({ editedFiles: fileTouches.getEditedFiles(), inspectedImages: fileTouches.getInspectedImages(), onOpenFile: trailOpts.onOpenFile });
    if (bar) { summarySlot.replaceChildren(bar); summarySlot.hidden = false; }
    collapseTurnWorklog({ turn, thoughtAcc, toolStack, mdHost, stepCount: allSteps.length, groupCount: stepGroups.count, durationMs, hasSummary: Boolean(textBuf.trim() || fin.content) });
  };

  const applyEvent = (evt, evtOpts) => {
    const p = evt?.payload || {}, t = evt?.eventType, tName = p.toolName || evt?.toolName;
    if (t === 'thought_delta') { appendThought(p.text); return done; }
    if (t === 'assistant_delta') { textBuf += String(p.text || ''); mdDirty = true; scheduler.schedule(); return done; }
    if (!evtOpts?.isReplay) scheduler.flush();
    if (t === 'turn_started') {
      if (p.checkpointId) { ckptEl.textContent = p.checkpointId; ckptEl.hidden = false; }
      if (p.provider || p.modelId) {
        opts.provider = p.provider || opts.provider;
        opts.modelId = p.modelId || opts.modelId;
        const nodes = [mxProviderChip({ provider: opts.provider, modelId: opts.modelId }, { modelLabel: opts.modelId || '-' })];
        if (p.isStrictCoordinator) nodes.push(h('span', { className: 'mx-tag' }, 'Orchestrator'));
        modelEl.replaceChildren(...nodes);
      }
    }
    else if (t === 'tool_start') {
      if (!evtOpts?.isReplay && textBuf.trim()) { stepGroups.addNarration(textBuf); textBuf = ''; mdDirty = false; resetMdCache(); mdHost.replaceChildren(); }
      getStep(p.callId, tName, p.arguments, p.source);
      const argFp = extractFileArgPath(tName, p.arguments ?? p.args);
      if (argFp) { const rec = { filePath: argFp, toolName: tName, args: p.arguments ?? p.args }; if (p.callId) pendingFiles.set(p.callId, rec); lastPendingFile = rec; }
    } else if (t === 'tool_diff') {
      getStep(p.callId, tName || 'edit_file').appendDiff(p.filePath, p.diffText);
      fileTouches.recordDiff(p.filePath, p.diffText);
      trailOpts.onStepEvent?.({ kind: 'file', filePath: p.filePath, diffText: p.diffText, toolName: tName });
    } else if (t === 'tool_result') {
      getStep(p.callId, tName).finish(p.ok !== false, p.output, p.editedFile);
      const pf = p.callId ? pendingFiles.get(p.callId) : lastPendingFile;
      if (p.callId) pendingFiles.delete(p.callId);
      if (pf === lastPendingFile) lastPendingFile = null;
      const fp = p.ok !== false ? (p.editedFile || pf?.filePath) : null;
      if (fp) {
        if ((tName || pf?.toolName) === 'read_file') fileTouches.recordRead(fp, pf?.args, p.output); else if ((tName || pf?.toolName) === 'inspect_image') fileTouches.recordImage(fp);
        else if (p.editedFile) fileTouches.recordEdited(p.editedFile);
        trailOpts.onStepEvent?.({ kind: 'file', filePath: fp, toolName: tName || pf?.toolName });
      }
    } else if (t === 'status') {
      if (p.state === 'STEP_NARRATION' && p.text && !evtOpts?.isReplay) { textBuf = ''; mdDirty = false; resetMdCache(); mdHost.replaceChildren(); }
      if (p.state === 'CONTEXT_USAGE' && (p.costUsd !== undefined || p.totalTokens !== undefined)) {
        const nextStats = fmtStats(p.costUsd, p.totalTokens, p);
        if (statsEl.textContent !== nextStats) statsEl.textContent = nextStats;
      }
      applyStreamStatusEvent(p, { opts, trailOpts, toolStack, stepGroups, modelEl, approvalsById, subStepsById }, evtOpts);
    } else if (t === 'turn_completed' || t === 'turn_aborted' || t === 'turn_error') {
      if (!evtOpts?.isReplay) trailOpts.onStepEvent?.({ kind: 'browser_idle' });
      finalize({ status: p.status || (t === 'turn_aborted' ? 'ABORTED' : t === 'turn_error' ? 'FAILED' : 'COMPLETED'), content: p.content, reasoningText: p.reasoningText, costUsd: p.costUsd, totalTokens: p.totalTokens, inputTokens: p.inputTokens, outputTokens: p.outputTokens, inputCostUsd: p.inputCostUsd, outputCostUsd: p.outputCostUsd, resolvedModelId: p.resolvedModelId, checkpointId: p.checkpointId, completedAt: evt?.createdAt || p.completedAt, isReplay: Boolean(evtOpts?.isReplay), error: p.error, errorDetail: p.errorDetail });
    }
    return done;
  };
  return { turn, appendThought, setMarkdown, applyEvent, finalize };
}

/** Creates a controller managing transcript rendering and live SSE turn streaming inside `trailEl`. */
export function createHarnessTrailController(trailEl, opts = {}) {
  let scrollRaf = 0;
  const allSubStepsById = new Map();
  const flushScroll = (force = false) => {
    if (force || (opts.shouldAutoScroll ? opts.shouldAutoScroll() : true)) trailEl.scrollTop = trailEl.scrollHeight;
    opts.onTrailChange?.();
  };
  const scrollBottom = (force = false) => {
    if (force || typeof requestAnimationFrame !== 'function') {
      if (scrollRaf && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(scrollRaf); scrollRaf = 0; }
      flushScroll(force);
      return;
    }
    if (!scrollRaf) {
      scrollRaf = requestAnimationFrame(() => { scrollRaf = 0; flushScroll(false); });
    }
  };
  const clearEmpty = () => trailEl.querySelector?.('.mx-empty')?.remove();
  const appendSubAgentAckCard = (text, host = trailEl, skipScroll = false) => { if (host === trailEl) clearEmpty(); host.append(buildSubAgentAckCard(text, renderSafeMarkdown)); if (!skipScroll) scrollBottom(true); };

  const appendUserTurn = (e, host = trailEl, skipScroll = false) => {
    if (isSubAgentAckContent(e?.content)) { appendSubAgentAckCard(e.content, host, skipScroll); return; }
    if (host === trailEl) clearEmpty();
    host.append(buildUserTurnCard({ e, opts, mkCopyBtn, createTurnTimeEl, renderInlineMentionText, renderChatAttachmentStrip }));
    if (!skipScroll) scrollBottom(true);
  };

  const appendSystemCard = (text, status = 'SYSTEM', host = trailEl, skipScroll = false) => {
    if (host === trailEl) clearEmpty();
    host.append(h('article', { className: 'harness-turn is-system' },
      h('div', { className: 'harness-turn-meta' },
        h('div', { className: 'mx-tool-meta' }, mxStatus(statusKey(status), { text: status }), h('span', { className: 'mx-meta-line' }, 'CONTROL PLANE')),
      ),
      renderSafeMarkdown(text),
    ));
    if (!skipScroll) scrollBottom(true);
  };

  const appendPendingMessageCard = (args) => {
    clearEmpty();
    const res = buildPendingMessageCard({ ...args, renderSafeMarkdown, statusKey });
    trailEl.append(res.card);
    scrollBottom(true);
    return res;
  };

  const renderTranscript = (entries, activeRunId, renderOpts = {}) => {
    if (scrollRaf && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(scrollRaf); scrollRaf = 0; }
    allSubStepsById.clear();
    return renderTranscriptIntoTrail({
      entries, activeRunId, renderOpts, trailEl, opts: { ...opts, allSubStepsById }, mxEmptyState,
      appendUserTurn, appendSubAgentAckCard, appendSystemCard,
      isHandoffLinkedContent, isRedundantSubAgentSystemMsg, createAssistantTurn, scrollBottom,
    });
  };

  const beginStreamingTurn = (turnId, provider, modelId) => {
    clearEmpty();
    const autoFollow = opts.shouldAutoScroll ? opts.shouldAutoScroll() : true;
    const block = createAssistantTurn({ turnId, provider, modelId, status: 'STREAMING', costUsd: 0, tokens: 0, createdAt: new Date().toISOString(), openThought: true }, { ...opts, allSubStepsById, onStreamFrame: () => scrollBottom(false) });
    trailEl.append(block.turn);
    scrollBottom(autoFollow);
    return { applyEvent(evt) { const f = block.applyEvent(evt); if (evt?.eventType !== 'thought_delta' && evt?.eventType !== 'assistant_delta') scrollBottom(false); return f; }, finalize(meta) { block.finalize(meta); scrollBottom(false); } };
  };
  const syncSubAgentStatus = (subagentId, patch) => { const row = subagentId ? allSubStepsById.get(subagentId) : null; if (row && patch) row.update(patch); };
  return { renderTranscript, appendUserTurn, appendSystemCard, appendPendingMessageCard, appendSubAgentAckCard, beginStreamingTurn, syncSubAgentStatus };
}
