/** @fileoverview CSP-safe Markdown/diff renderer and live SSE + historical transcript trail controller. */
import { renderSafeMarkdown } from './markdown-renderer.js';
import { createStepRow, createSubAgentStepRow } from './harness-step-row.js';
import { createApprovalCard } from './harness-approval-card.js';
import { formatApiError } from './error-formatter.js';
import { createStreamFrameScheduler, createThoughtPacer } from './stream-frame-scheduler.js';
import { renderChatAttachmentStrip } from './harness-composer-chips.js';
import { renderInlineMentionText } from './harness-composer-mentions.js';
import { buildSubAgentAckCard, isHandoffLinkedContent, isRedundantSubAgentSystemMsg, isSubAgentAckContent } from './harness-suback-card.js';
import { extractFileArgPath } from './harness-inspector-files.js';

export { renderSafeMarkdown };

const mk = (tag, cls, text, css, props) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (css) Object.assign(n.style, css);
  return n;
};
const fmtStats = (cost, tok, extra) => (extra?.inputTokens || extra?.outputTokens
  ? `In ${Number(extra.inputTokens || 0).toLocaleString()} ($${Number(extra.inputCostUsd || 0).toFixed(4)}) · Out ${Number(extra.outputTokens || 0).toLocaleString()} ($${Number(extra.outputCostUsd || 0).toFixed(4)}) · ${Number(tok || 0).toLocaleString()} tok ($${Number(cost || 0).toFixed(4)})`
  : `$${Number(cost || 0).toFixed(4)} · ${Number(tok || 0).toLocaleString()} tok`);
const mkCopyBtn = (getText, title = 'Copy message') => { const b = mk('button', 'btn btn-xs btn-ghost', 'Copy', null, { type: 'button', title }); b.addEventListener('click', () => { const txt = String(getText() || '').trim(); if (!txt) return; void navigator.clipboard?.writeText(txt).then(() => { b.textContent = '✓ Copied'; setTimeout(() => { if (b.isConnected) b.textContent = 'Copy'; }, 1400); }); }); return b; };
const statusCls = (s) => (s === 'COMPLETED' ? 'badge badge-openai' : s === 'FAILED' || s === 'ABORTED' || s === 'PAUSED_GATE' ? 'badge badge-danger' : 'badge badge-gold');

function createAssistantTurn(opts, trailOpts) {
  const turn = mk('article', 'harness-turn is-assistant');
  if (opts.turnId) turn.dataset.turnId = String(opts.turnId);
  const meta = mk('div', 'harness-turn-meta'), metaL = mk('div', null, null, { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' });
  const statusEl = mk('span', statusCls(opts.status), opts.status || 'STREAMING');
  const ckptEl = mk('span', 'badge badge-gold', opts.checkpointId || '', { display: opts.checkpointId ? '' : 'none' });
  const modelEl = mk('span', null, opts.resolvedModelId && opts.resolvedModelId !== opts.modelId ? `${opts.provider || '-'} / ${opts.modelId || '-'} → ${opts.resolvedModelId}` : `${opts.provider || '-'} / ${opts.modelId || '-'}`);
  const statsEl = mk('span', null, fmtStats(opts.costUsd, opts.tokens, opts));
  metaL.append(mk('span', 'badge badge-gemini', 'ASSISTANT'), modelEl, statusEl, ckptEl);
  const metaR = mk('div', null, null, { display: 'flex', alignItems: 'center', gap: '6px' });
  metaR.append(statsEl, mkCopyBtn(() => textBuf, 'Copy response'));
  meta.append(metaL, metaR);

  const thoughtAcc = mk('details', 'thought-acc', null, null, { open: Boolean(opts.openThought), hidden: true });
  const thoughtSum = mk('summary'), thoughtCount = mk('span', 'muted', 'Reasoning'), thoughtBody = mk('div', 'thought-acc-body');
  thoughtSum.append(mk('span', null, 'Thought Process'), thoughtCount); thoughtAcc.append(thoughtSum, thoughtBody);
  const toolStack = mk('div', 'step-stack', null, { display: 'none' }), mdHost = mk('div'), errEl = mk('div', 'harness-error-box', '', { display: 'none' });
  if (opts.status === 'STREAMING') mdHost.append(mk('span', 'muted', 'Waiting for model response…'));
  turn.append(meta, thoughtAcc, toolStack, mdHost, errEl);
  let thoughtChars = 0, textBuf = '', mdDirty = false, done = false, thoughtStartMs = 0, thoughtDoneLabel = '', userToggledThought = false, collapseTimer = 0;
  thoughtSum.addEventListener?.('click', () => { userToggledThought = true; if (collapseTimer) { clearTimeout(collapseTimer); collapseTimer = 0; } });
  const pacer = createThoughtPacer(), stepsByCall = new Map(), subStepsById = new Map(), approvalsById = new Map(), allSteps = [], pendingFiles = new Map();
  let lastPendingFile = null;
  const getStep = (callId, toolName, args) => {
    if (callId && stepsByCall.has(callId)) return stepsByCall.get(callId);
    const rev = [...allSteps].reverse().find((s) => !callId && s.running && s.toolName === (toolName || 'tool'));
    if (rev) return rev;
    toolStack.style.display = 'flex';
    const step = createStepRow({ toolName, args, onOpenFile: trailOpts.onOpenFile }); toolStack.append(step.el); if (callId) stepsByCall.set(callId, step); allSteps.push(step); return step;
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
      thoughtAcc.hidden = false; if (!userToggledThought) thoughtAcc.open = true;
      thoughtBody.append(document.createTextNode(chunk)); thoughtChars += chunk.length;
      if (typeof thoughtBody.scrollHeight === 'number') thoughtBody.scrollTop = thoughtBody.scrollHeight;
      thoughtCount.textContent = pacer.hasPending() ? `Thinking… · ${thoughtChars} chars` : (done || textBuf ? (thoughtDoneLabel || `${thoughtChars} chars`) : `Thinking… · ${thoughtChars} chars`);
      changed = true;
    }
    if (mdDirty) {
      mdDirty = false;
      if (thoughtChars > 0 && !thoughtDoneLabel && !pacer.hasPending()) { const secs = thoughtStartMs ? ((Date.now() - thoughtStartMs) / 1000).toFixed(1) : ''; thoughtDoneLabel = secs ? `Thought ${secs}s · ${thoughtChars} chars` : `${thoughtChars} chars`; thoughtCount.textContent = thoughtDoneLabel; }
      mdHost.replaceChildren(textBuf ? renderSafeMarkdown(textBuf) : mk('span'));
      changed = true;
    }
    if (pacer.hasPending()) scheduler.schedule();
    else if (done && thoughtChars > 0) { if (!thoughtDoneLabel) thoughtDoneLabel = thoughtStartMs ? `Thought ${((Date.now() - thoughtStartMs) / 1000).toFixed(1)}s · ${thoughtChars} chars` : `${thoughtChars} chars`; thoughtCount.textContent = thoughtDoneLabel; scheduleAutoCollapse(); }
    if (changed) trailOpts.onStreamFrame?.();
  };
  scheduler = createStreamFrameScheduler(() => flushPending(false), 32);
  const appendThought = (chunk, immediate = false) => {
    if (!chunk) return;
    if (!thoughtStartMs) thoughtStartMs = Date.now();
    pacer.enqueue(chunk);
    if (immediate) flushPending(true); else scheduler.schedule();
  };
  const setMarkdown = (txt) => { textBuf = String(txt || ''); mdDirty = false; mdHost.replaceChildren(textBuf ? renderSafeMarkdown(textBuf) : mk('span')); };
  const finalize = (fin = {}) => {
    done = true; flushPending(!pacer.canPace); const st = fin.status || 'COMPLETED';
    statusEl.className = statusCls(st); statusEl.textContent = st;
    if (fin.checkpointId) { ckptEl.textContent = fin.checkpointId; ckptEl.style.display = ''; }
    if (fin.resolvedModelId && fin.resolvedModelId !== opts.modelId) modelEl.textContent = `${opts.provider || '-'} / ${opts.modelId || '-'} → ${fin.resolvedModelId}`;
    if (fin.costUsd !== undefined || fin.totalTokens !== undefined) statsEl.textContent = fmtStats(fin.costUsd, fin.totalTokens, fin);
    if (fin.reasoningText && thoughtChars === 0 && !pacer.hasPending()) appendThought(fin.reasoningText, true);
    if (!pacer.hasPending()) {
      if (thoughtChars === 0) thoughtAcc.hidden = true; else { thoughtCount.textContent = thoughtDoneLabel || `${thoughtChars} chars`; scheduleAutoCollapse(); }
    } else scheduler.schedule();
    if (fin.content && !textBuf) setMarkdown(fin.content);
    else if (!textBuf && !fin.content) mdHost.replaceChildren();
    if (fin.error) {
      const fmt = formatApiError(fin.error, { provider: opts.provider, modelId: opts.modelId }), detail = fin.errorDetail || fmt.detail;
      errEl.replaceChildren(mk('div', null, fmt.summary));
      if (detail) { const det = mk('details', null, null, { marginTop: '6px' }); det.append(mk('summary', null, 'Technical details', { fontSize: '10.5px', cursor: 'pointer', opacity: '0.8' }), mk('pre', null, detail, { margin: '6px 0 0', fontSize: '10.5px', whiteSpace: 'pre-wrap', maxHeight: '220px', overflow: 'auto' })); errEl.append(det); }
      if ((st === 'FAILED' || st === 'ABORTED') && (fin.checkpointId || opts.checkpointId) && trailOpts.onRollbackCheckpoint) {
        const rb = mk('button', 'btn btn-xs btn-danger', 'Rollback Checkpoint ↩', { marginTop: '6px' }, { type: 'button' });
        rb.addEventListener('click', () => { rb.disabled = true; void trailOpts.onRollbackCheckpoint(fin.checkpointId || opts.checkpointId); });
        errEl.append(rb);
      }
      errEl.style.display = 'block';
    }
    const aborted = st === 'FAILED' || st === 'ABORTED';
    for (const s of allSteps) s.stop(aborted); for (const s of subStepsById.values()) s.stop?.(aborted);
  };
  const applyEvent = (evt) => {
    const p = evt?.payload || {}, t = evt?.eventType, tName = p.toolName || evt?.toolName;
    if (t === 'thought_delta') { appendThought(p.text); return done; }
    if (t === 'assistant_delta') { textBuf += String(p.text || ''); mdDirty = true; scheduler.schedule(); return done; }
    scheduler.flush();
    if (t === 'turn_started' && p.checkpointId) { ckptEl.textContent = p.checkpointId; ckptEl.style.display = ''; }
    else if (t === 'tool_start') { getStep(p.callId, tName, p.arguments); const argFp = extractFileArgPath(tName, p.arguments ?? p.args); if (argFp) { const rec = { filePath: argFp, toolName: tName }; if (p.callId) pendingFiles.set(p.callId, rec); lastPendingFile = rec; } }
    else if (t === 'tool_diff') { getStep(p.callId, tName || 'edit_file').appendDiff(p.filePath, p.diffText); trailOpts.onStepEvent?.({ kind: 'file', filePath: p.filePath, diffText: p.diffText, toolName: tName }); }
    else if (t === 'tool_result') { getStep(p.callId, tName).finish(p.ok !== false, p.output, p.editedFile); const pf = p.callId ? pendingFiles.get(p.callId) : lastPendingFile; if (p.callId) pendingFiles.delete(p.callId); if (pf === lastPendingFile) lastPendingFile = null; const fp = p.ok !== false ? (p.editedFile || pf?.filePath) : null; if (fp) trailOpts.onStepEvent?.({ kind: 'file', filePath: fp, toolName: tName || pf?.toolName }); }
    else if (t === 'status' && p.state === 'TOOL_APPROVAL_REQUIRED') {
      const id = String(p.approvalId || '');
      if (id && !approvalsById.has(id)) { toolStack.style.display = 'flex'; const card = createApprovalCard({ payload: p, onResolve: trailOpts.onResolveApproval, onPickFolder: trailOpts.onPickFolder }); approvalsById.set(id, card); toolStack.append(card.el); }
    } else if (t === 'status' && p.state === 'TOOL_APPROVAL_RESOLVED') {
      approvalsById.get(String(p.approvalId || ''))?.resolveState?.({ approved: Boolean(p.approved), alwaysAllow: Boolean(p.alwaysAllow), workingDir: p.workingDir, action: p.action });
      if (p.approved && p.workingDir) trailOpts.onImpromptuDirChanged?.(p.workingDir);
    } else if (t === 'status' && p.state === 'MODEL_ALIAS_RESOLVED') {
      modelEl.textContent = `${opts.provider || '-'} / ${p.requestedModelId || opts.modelId || '-'} → ${p.resolvedModelId || '-'}`;
    } else if (t === 'status' && (p.state === 'SUBAGENT_PROGRESS' || p.state === 'SUBAGENT_RECEIPT')) {
      const key = p.subagentId || p.childNodeId, merged = p.state === 'SUBAGENT_RECEIPT' && p.receipt ? { ...p, ...p.receipt, message: p.receipt.summaryExcerpt || p.message } : p;
      if (key && subStepsById.has(key)) subStepsById.get(key).update(merged);
      else { toolStack.style.display = 'flex'; const row = createSubAgentStepRow({ payload: merged, onOpenSubAgent: trailOpts.onOpenSubAgent, onCancelSubAgent: trailOpts.onCancelSubAgent, onRevertSubAgent: trailOpts.onRevertSubAgent, onOpenFile: trailOpts.onOpenFile }); if (key) subStepsById.set(key, row); toolStack.append(row.el); }
      trailOpts.onStepEvent?.({ kind: 'subagent', payload: merged });
    } else if (t === 'status' && (p.state === 'BROWSER_ACTION' || p.state === 'BROWSER_FRAME')) trailOpts.onStepEvent?.({ kind: 'browser', payload: p });
    else if (t === 'turn_completed' || t === 'turn_aborted' || t === 'turn_error') { trailOpts.onStepEvent?.({ kind: 'browser_idle' });
      finalize({ status: p.status || (t === 'turn_aborted' ? 'ABORTED' : t === 'turn_error' ? 'FAILED' : 'COMPLETED'), content: p.content, reasoningText: p.reasoningText, costUsd: p.costUsd, totalTokens: p.totalTokens, inputTokens: p.inputTokens, outputTokens: p.outputTokens, inputCostUsd: p.inputCostUsd, outputCostUsd: p.outputCostUsd, resolvedModelId: p.resolvedModelId, checkpointId: p.checkpointId, error: p.error, errorDetail: p.errorDetail });
    }
    return done;
  };
  return { turn, appendThought, setMarkdown, applyEvent, finalize };
}

/** Creates a controller managing transcript rendering and live SSE turn streaming inside `trailEl`. */
export function createHarnessTrailController(trailEl, opts = {}) {
  const scrollBottom = (force = false) => { if (force || (opts.shouldAutoScroll ? opts.shouldAutoScroll() : true)) trailEl.scrollTop = trailEl.scrollHeight; opts.onTrailChange?.(); };
  const clearEmpty = () => trailEl.querySelector('.empty-state')?.remove();
  const appendSubAgentAckCard = (text) => { clearEmpty(); trailEl.append(buildSubAgentAckCard(text, renderSafeMarkdown)); scrollBottom(true); };
  const appendUserTurn = (e) => {
    if (isSubAgentAckContent(e?.content)) { appendSubAgentAckCard(e.content); return; }
    clearEmpty(); const turn = mk('article', 'harness-turn is-user'); turn.dataset.turnId = e.id || '';
    const meta = mk('div', 'harness-turn-meta'), metaL = mk('div', null, null, { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' });
    metaL.append(mk('span', 'badge badge-gold', 'USER'), mk('span', null, `${e.provider || '-'} / ${e.modelId || '-'}`)); meta.append(metaL);
    const metaR = mk('div', null, null, { display: 'flex', alignItems: 'center', gap: '6px' }); metaR.append(mkCopyBtn(() => e.content || '', 'Copy prompt'));
    if (e.id && opts.onRevertTurn) { const revBtn = mk('button', 'btn btn-xs btn-ghost harness-revert-btn', 'Revert ↩', null, { type: 'button', title: 'Revert conversation and files to this turn' }); revBtn.addEventListener('click', () => { void opts.onRevertTurn(e); }); metaR.append(revBtn); }
    meta.append(metaR); const body = mk('div', null, null, { whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: '#F7F4EF' }); body.append(renderInlineMentionText(e.content || ''));
    const attStrip = renderChatAttachmentStrip(e, opts.workspaceId); turn.append(meta, body); if (attStrip) turn.append(attStrip); trailEl.append(turn); scrollBottom(true);
  };
  const appendSystemCard = (text, status = 'SYSTEM') => { clearEmpty(); const turn = mk('article', 'harness-turn is-system'), meta = mk('div', 'harness-turn-meta'); meta.append(mk('span', statusCls(status), status), mk('span', null, 'CONTROL PLANE')); turn.append(meta, renderSafeMarkdown(text)); trailEl.append(turn); scrollBottom(true); };
  const renderTranscript = (entries, activeRunId) => {
    trailEl.replaceChildren(); let streamingBlock = null;
    if (!entries?.length) { trailEl.append(mk('div', 'empty-state muted', 'No turns yet. Enter a prompt below to start streaming.')); opts.onTrailChange?.(); return null; }
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e.role === 'user') appendUserTurn({ id: e.id || e.turnId, turnIndex: e.turnIndex, content: e.content, provider: e.provider, modelId: e.modelId, attachments: e.attachments, skills: e.skills, files: e.files, folders: e.folders, mcpTools: e.mcpTools, createdAt: e.createdAt });
      else if (e.role === 'system') {
        if (isHandoffLinkedContent(e.content)) appendSubAgentAckCard(e.content);
        else if (!isRedundantSubAgentSystemMsg(e.content, entries[i + 1])) appendSystemCard(e.content, e.status || 'SYSTEM');
      }
      else {
        const isLive = Boolean(activeRunId) && i === entries.length - 1 && e.status === 'STREAMING';
        const st = e.status === 'STREAMING' && !isLive ? 'INTERRUPTED' : (e.status || 'COMPLETED');
        const block = createAssistantTurn({ turnId: e.turnId || e.id, provider: e.provider, modelId: e.modelId, resolvedModelId: e.resolvedModelId, status: st, costUsd: e.costUsd, tokens: e.tokens ?? e.totalTokens ?? 0, inputTokens: e.inputTokens, outputTokens: e.outputTokens, inputCostUsd: e.inputCostUsd, outputCostUsd: e.outputCostUsd, checkpointId: e.checkpointId, openThought: isLive }, { ...opts, onStreamFrame: () => scrollBottom(false) });
        if (isLive) streamingBlock = { applyEvent(evt) { const f = block.applyEvent(evt); if (evt?.eventType !== 'thought_delta' && evt?.eventType !== 'assistant_delta') scrollBottom(false); return f; }, finalize(meta) { block.finalize(meta); scrollBottom(false); } };
        else {
          if (e.reasoningText) block.appendThought(e.reasoningText, true);
          for (const evt of e.events || []) if ((evt.eventType !== 'thought_delta' || !e.reasoningText) && (evt.eventType !== 'assistant_delta' || !e.content)) block.applyEvent(evt);
          const hasErrEvt = (e.events || []).some((ev) => ev.eventType === 'turn_error');
          const rawErr = st === 'FAILED' && !hasErrEvt && e.content && /HTTP \d{3}:|RESOURCE_EXHAUSTED|\{\s*"error"/i.test(e.content) ? e.content : undefined;
          if (e.content && !rawErr) block.setMarkdown(e.content);
          block.finalize({ status: st, content: rawErr ? '' : (e.content || (e.status === 'STREAMING' ? 'Turn interrupted before completion (no active stream).' : '')), costUsd: e.costUsd, totalTokens: e.tokens ?? e.totalTokens ?? 0, inputTokens: e.inputTokens, outputTokens: e.outputTokens, inputCostUsd: e.inputCostUsd, outputCostUsd: e.outputCostUsd, resolvedModelId: e.resolvedModelId, checkpointId: e.checkpointId, error: rawErr });
        }
        trailEl.append(block.turn);
      }
    }
    scrollBottom(true); return streamingBlock;
  };
  const beginStreamingTurn = (turnId, provider, modelId) => {
    clearEmpty(); const autoFollow = opts.shouldAutoScroll ? opts.shouldAutoScroll() : true;
    const block = createAssistantTurn({ turnId, provider, modelId, status: 'STREAMING', costUsd: 0, tokens: 0, openThought: true }, { ...opts, onStreamFrame: () => scrollBottom(false) });
    trailEl.append(block.turn); scrollBottom(autoFollow);
    return { applyEvent(evt) { const f = block.applyEvent(evt); if (evt?.eventType !== 'thought_delta' && evt?.eventType !== 'assistant_delta') scrollBottom(false); return f; }, finalize(meta) { block.finalize(meta); scrollBottom(false); } };
  };
  return { renderTranscript, appendUserTurn, appendSystemCard, appendSubAgentAckCard, beginStreamingTurn };
}
