/** @fileoverview Helper utilities for the Node Harness composer (DOM builder, attachment reader, thinking controls). */

const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_BIN_BYTES = 4 * 1024 * 1024;
const TEXT_EXT_RE = /\.(txt|md|markdown|ts|tsx|js|mjs|cjs|jsx|json|css|scss|html|htm|xml|svg|yaml|yml|toml|ini|env|sh|bash|zsh|ps1|py|rb|rs|go|java|kt|c|cpp|h|hpp|sql|csv|log|gitignore)$/i;

export const THINKING_OPTIONS = [
  ['auto', 'Thinking: Auto'], ['off', 'Thinking: Off'], ['low', 'Thinking: Low'], ['medium', 'Thinking: Medium'], ['high', 'Thinking: High'], ['xhigh', 'Thinking: XHigh'], ['max', 'Thinking: Max'],
];

/** Creates a DOM element with optional className, textContent, properties, and inline CSS. */
export const mk = (tag, cls, text, props, css) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (props) for (const [k, v] of Object.entries(props)) { if (k.startsWith('aria-')) n.setAttribute(k, String(v)); else n[k] = v; }
  if (css) Object.assign(n.style, css);
  return n;
};

/** Formats a byte count into a human-readable string. */
export const fmtBytes = (b) => (b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(2)} MB`);

const isTextFile = (file) => file.type.startsWith('text/') || /json|xml|javascript|typescript|ecmascript|svg/i.test(file.type) || TEXT_EXT_RE.test(file.name);

/** Reads a local File into a text or base64 attachment descriptor with size limits enforced. */
export function readAttachmentFile(file) {
  const textMode = isTextFile(file), limit = textMode ? MAX_TEXT_BYTES : MAX_BIN_BYTES;
  if (file.size > limit) return Promise.reject(new Error(`"${file.name}" exceeds ${textMode ? '2 MiB text' : '4 MiB binary'} limit.`));
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`Failed to read "${file.name}".`));
    reader.onload = () => {
      if (textMode) {
        const textContent = String(reader.result ?? ''), sizeBytes = new TextEncoder().encode(textContent).length;
        if (sizeBytes > MAX_TEXT_BYTES) { reject(new Error(`"${file.name}" exceeds 2 MiB text limit.`)); return; }
        resolve({ kind: 'text', name: file.name, mimeType: file.type || 'text/plain', sizeBytes, textContent });
      } else {
        const raw = String(reader.result ?? ''), idx = raw.indexOf(',');
        const contentBase64 = idx >= 0 ? raw.slice(idx + 1) : raw;
        resolve({ kind: file.type.startsWith('image/') ? 'image' : 'file', name: file.name, mimeType: file.type || 'application/octet-stream', sizeBytes: file.size, contentBase64 });
      }
    };
    if (textMode) reader.readAsText(file); else reader.readAsDataURL(file);
  });
}

/** Builds the compact inline Thinking Level `<select>` element for the composer toolbar. */
export function buildThinkingSelect() {
  const sel = mk('select', 'composer-thinking-sel', null, { 'aria-label': 'Thinking level', title: 'Thinking / Reasoning effort' });
  for (const [val, label] of THINKING_OPTIONS) sel.appendChild(mk('option', null, label, { value: val }));
  sel.value = 'auto';
  return sel;
}

/** Resolves `{ supportsThinking, thinkingLevel }` for a provider/modelId from `ctx.state`. */
export function resolveModelThinking(ctx, provider, modelId) {
  const list = Array.isArray(ctx?.state?.availableModels) ? ctx.state.availableModels : [];
  const hit = list.find((m) => m.provider === provider && m.modelId === modelId) || list.find((m) => m.modelId === modelId);
  const supportsThinking = hit ? Boolean(hit.supportsThinking) : true;
  if (!supportsThinking) return { supportsThinking: false, thinkingLevel: 'off' };
  const orchDef = ctx?.state?.orchestration?.orchestrator?.thinkingLevel || ctx?.state?.settings?.orchestration?.orchestrator?.thinkingLevel;
  const def = ctx?.state?.settings?.modelThinkingDefaults?.[`${provider}::${modelId}`] || orchDef || hit?.defaultThinkingLevel || 'auto';
  return { supportsThinking, thinkingLevel: def };
}

const SSE_EVENTS = ['turn_started', 'thought_delta', 'tool_start', 'tool_diff', 'tool_result', 'assistant_delta', 'status', 'turn_completed', 'turn_error', 'turn_aborted'];
const TERMINAL = new Set(['turn_completed', 'turn_error', 'turn_aborted']);

/** Opens a live SSE stream for `runId` and wires terminal/error events to `liveTurn` and callbacks. */
export function openTurnSseStream({ runId, liveTurn, isActive, onTerminal, onDisconnect }) {
  const es = new EventSource('/api/turns/' + encodeURIComponent(runId) + '/stream');
  let errCount = 0, closed = false;
  for (const evtName of SSE_EVENTS) {
    es.addEventListener(evtName, (msg) => {
      if (!isActive(es)) return;
      errCount = 0;
      let parsed; try { parsed = JSON.parse(msg.data); } catch { return; }
      liveTurn.applyEvent(parsed);
      if (TERMINAL.has(evtName)) { closed = true; onTerminal(evtName, parsed); }
    });
  }
  es.onerror = () => {
    if (closed || !isActive(es)) return;
    errCount += 1;
    if (es.readyState !== EventSource.CLOSED && errCount < 3) return;
    closed = true; es.close?.(); onDisconnect();
  };
  return es;
}

/** Subscribes to node-level SSE events (background sub-agent `2b`/`2a` continuations). */
export function openNodeEventsStream({ nodeId, isDisposed, onContinuationStarted }) {
  if (typeof EventSource === 'undefined' || !nodeId) return null;
  const es = new EventSource('/api/nodes/' + encodeURIComponent(nodeId) + '/events');
  let errCount = 0;
  es.addEventListener('continuation_started', (msg) => {
    errCount = 0;
    if (isDisposed?.()) { es.close?.(); return; }
    try { onContinuationStarted?.(JSON.parse(msg.data)); } catch { /* ignore */ }
  });
  es.onerror = () => {
    errCount += 1;
    if (isDisposed?.() || es.readyState === EventSource.CLOSED || errCount >= 3) es.close?.();
  };
  return es;
}

/** Attaches background sub-agent continuation SSE stream to an active Harness view. */
export function attachNodeContinuationStream({ nodeId, isDisposed, getActiveRunId, setActiveRun, trail, composer, curProvider, curModelId, ctx, drawer, onStop }) {
  return openNodeEventsStream({
    nodeId, isDisposed,
    onContinuationStarted: (ev) => {
      if (!ev?.runId || getActiveRunId() === ev.runId) return;
      const prevEs = getActiveRunId('es');
      if (prevEs && typeof prevEs.close === 'function') prevEs.close();
      if (ev.ackPrompt && trail.appendSubAgentAckCard) trail.appendSubAgentAckCard(ev.ackPrompt);
      else if (ev.systemMsg) trail.appendSystemCard(ev.systemMsg, 'SUBAGENT_ACK');
      const liveTurn = trail.beginStreamingTurn(ev.turnId, ev.provider || curProvider, ev.modelId || curModelId);
      const es = openTurnSseStream({
        runId: ev.runId, liveTurn, isActive: (curEs) => !isDisposed() && curEs === getActiveRunId('es'),
        onTerminal: () => { onStop(); ctx?.refreshTopTelemetry?.(); drawer?.refresh?.(); },
        onDisconnect: () => { onStop(); liveTurn.finalize({ status: 'FAILED', error: 'Continuation stream disconnected.' }); },
      });
      setActiveRun(ev.runId, es);
      composer.syncStreaming();
    },
  });
}

function stepsToTurnEvents(steps) {
  const evts = [];
  for (const s of steps || []) {
    const callId = `sub-step-${s.seq ?? evts.length}`;
    const toolName = s.toolName || (s.kind === 'diff' ? 'edit_file' : s.kind || 'step');
    if (s.kind === 'thought') {
      if (s.text) evts.push({ eventType: 'thought_delta', payload: { text: `${s.text}\n` } });
    } else if (s.kind !== 'user') {
      evts.push({ eventType: 'tool_start', payload: { callId, toolName, arguments: s.filePath ? { filePath: s.filePath } : (s.text ? { summary: s.text } : {}) } });
      if (s.kind === 'diff' || s.diffText) evts.push({ eventType: 'tool_diff', payload: { callId, toolName, filePath: s.filePath, diffText: s.diffText || '' } });
      evts.push({ eventType: 'tool_result', payload: { callId, toolName, ok: s.ok !== false, output: s.text || '', editedFile: s.filePath } });
    }
  }
  return evts;
}

/** Converts a SubAgentRunView into PersistedTurnView[] entries for createHarnessTrailController. */
export function buildSubAgentTranscript(run) {
  if (!run) return [];
  const stepSegments = [[]];
  const consumedUserSteps = [];
  for (const s of run.steps || []) {
    if (s.kind === 'user') {
      consumedUserSteps.push({ text: String(s.text || '').trim(), createdAt: s.createdAt });
      stepSegments.push([]);
    } else {
      stepSegments[stepSegments.length - 1].push(s);
    }
  }
  const msgs = Array.isArray(run.messages) && run.messages.length ? run.messages : (run.task ? [{ role: 'user', content: run.task, createdAt: run.createdAt }] : []);
  const entries = [];
  let segIdx = 0, consumedIdx = 0, hasStreamingAsst = false;
  const isRunning = run.status === 'RUNNING';

  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role === 'user') {
      const text = String(m.content || '').trim();
      const isFollowUp = i > 0;
      const isConsumed = isFollowUp && consumedIdx < consumedUserSteps.length && consumedUserSteps[consumedIdx].text === text;
      const prev = entries[entries.length - 1];
      if (isFollowUp && prev?.role === 'user' && ((stepSegments[segIdx]?.length || 0) > 0 || isRunning)) {
        const st = isConsumed || !isRunning ? 'COMPLETED' : 'STREAMING';
        if (st === 'STREAMING') hasStreamingAsst = true;
        const segSteps = stepSegments[segIdx] || [];
        const segStartAt = prev?.createdAt || segSteps[0]?.createdAt || run.createdAt;
        const segEndAt = st === 'STREAMING' ? null : (segSteps.at(-1)?.createdAt || m.createdAt || run.completedAt || null);
        entries.push({ id: `${run.subagentId}-seg-${segIdx}`, turnIndex: entries.length, role: 'assistant', content: '', reasoningText: '', provider: run.provider, modelId: run.modelId, status: st, checkpointId: run.checkpointId, costUsd: 0, tokens: 0, events: stepsToTurnEvents(segSteps), createdAt: segStartAt, ...(segEndAt ? { completedAt: segEndAt } : {}) });
        segIdx++;
      }
      entries.push({ id: `${run.subagentId}-m-${i}`, turnIndex: entries.length, role: 'user', content: m.content || '', provider: run.provider, modelId: run.modelId, createdAt: m.createdAt || run.createdAt });
      if (isConsumed) {
        consumedIdx++;
      } else if (isFollowUp && isRunning) {
        entries.push({ id: `${run.subagentId}-q-${i}`, turnIndex: entries.length, role: 'system', status: 'STEERED', content: 'Queued for sub-agent — will be delivered as soon as the current tool step finishes.', createdAt: m.createdAt || run.createdAt });
      }
    } else {
      const segSteps = stepSegments[segIdx] || [];
      const prevUserAt = i > 0 && msgs[i - 1]?.role === 'user' ? msgs[i - 1].createdAt : null;
      const turnStartAt = prevUserAt || segSteps[0]?.createdAt || run.createdAt;
      const turnEndAt = m.createdAt || (segIdx === stepSegments.length - 1 ? run.completedAt : null) || segSteps.at(-1)?.createdAt || null;
      entries.push({ id: `${run.subagentId}-m-${i}`, turnIndex: entries.length, role: 'assistant', content: m.content || '', reasoningText: m.reasoningText || '', provider: run.provider, modelId: run.modelId, status: 'COMPLETED', checkpointId: run.checkpointId, costUsd: 0, tokens: 0, events: stepsToTurnEvents(segSteps), createdAt: turnStartAt, ...(turnEndAt ? { completedAt: turnEndAt } : {}) });
      segIdx++;
    }
  }
  const remSteps = stepSegments[segIdx] || [];
  const needTrailAsst = remSteps.length > 0 || (isRunning && !hasStreamingAsst) || (!entries.some((e) => e.role === 'assistant') && (run.summary || run.error || run.reasoningText));
  if (needTrailAsst && !(isRunning && hasStreamingAsst)) {
    const prevEntry = entries[entries.length - 1];
    const liveStartAt = (prevEntry?.role === 'user' ? prevEntry.createdAt : null) || remSteps[0]?.createdAt || run.createdAt;
    entries.push({ id: `${run.subagentId}-live`, turnIndex: entries.length, role: 'assistant', content: run.summary || '', reasoningText: run.reasoningText || '', provider: run.provider, modelId: run.modelId, status: isRunning ? 'STREAMING' : (run.status || 'COMPLETED'), checkpointId: run.checkpointId, costUsd: 0, tokens: 0, events: stepsToTurnEvents(remSteps), createdAt: liveStartAt, ...(!isRunning && run.completedAt ? { completedAt: run.completedAt } : {}) });
  }
  const lastAsst = [...entries].reverse().find((e) => e.role === 'assistant');
  if (lastAsst) {
    lastAsst.status = isRunning ? 'STREAMING' : (run.status || 'COMPLETED');
    lastAsst.costUsd = Number(run.costUsd || 0);
    lastAsst.tokens = Number(run.totalTokens || 0);
    if (!isRunning && run.completedAt && !lastAsst.completedAt) lastAsst.completedAt = run.completedAt;
    if (lastAsst.completedAt && lastAsst.createdAt === lastAsst.completedAt && run.createdAt && run.createdAt !== lastAsst.completedAt) lastAsst.createdAt = run.createdAt;
    if (!lastAsst.reasoningText && run.reasoningText) lastAsst.reasoningText = run.reasoningText;
    if (run.error && !lastAsst.content) lastAsst.content = `Error: ${run.error}`;
  }
  return entries;
}

/** Loads initial project node or quick chat conversation state and transcript for the harness view. */
export async function loadHarnessTarget(ctx, mode, target) {
  if (mode === 'project') {
    const isSub = String(target.nodeId || '').startsWith('sub-');
    const [graphRes, txRes, subRes] = await Promise.all([
      isSub ? ctx.invokeIpc('dag:getWorkspaceGraph', {}).catch(() => ({ nodes: [], edges: [], groups: [] })) : ctx.invokeIpc('dag:getWorkspaceGraph', {}),
      ctx.invokeIpc('orchestrator:getNodeTranscript', { nodeId: target.nodeId }).catch(() => ({ transcript: [] })),
      isSub ? ctx.invokeIpc('subagent:get', { subagentId: target.nodeId }).catch(() => ({ run: null })) : Promise.resolve({ run: null }),
    ]);
    const groups = Array.isArray(graphRes?.groups) ? graphRes.groups : [];
    if (ctx?.state) ctx.state.groups = groups;
    const rawNode = (graphRes?.nodes || []).find((n) => n.id === target.nodeId) || null;
    const subRun = subRes?.run || null;
    if (subRun) {
      const node = {
        ...(rawNode || {}),
        id: subRun.subagentId,
        data: { ...(rawNode?.data || {}), label: `Sub-agent (${subRun.role}): ${String(subRun.task || '').slice(0, 48)}`, provider: subRun.provider, modelId: subRun.modelId, role: subRun.role, status: subRun.status, parentNodeId: subRun.parentNodeId, phase: 'EXECUTE', costUsd: subRun.costUsd, tokens: subRun.totalTokens },
      };
      const realTx = Array.isArray(txRes?.transcript) ? txRes.transcript : [];
      const transcript = realTx.length > 0 && (!subRun.steps || subRun.steps.length === 0) ? realTx : buildSubAgentTranscript(subRun);
      ctx?.setSelectedNodeInfo?.({ id: node.id, label: node.data.label, phase: node.data.phase, provider: node.data.provider, modelId: node.data.modelId });
      return { node, groups, conv: null, handoffMd: '', transcript, subagentRun: subRun };
    }
    if (!rawNode) throw new Error(`Conversation node "${target.nodeId}" not found.`);
    const handoffMd = rawNode.data?.cognitiveHandoffMd || (graphRes?.edges || []).find((e) => e.target === rawNode.id && e.metadata?.handoffMarkdown)?.metadata?.handoffMarkdown || '';
    const transcript = Array.isArray(txRes?.transcript) ? txRes.transcript : [];
    ctx?.setSelectedNodeInfo?.({ id: rawNode.id, label: rawNode.data?.label || rawNode.id, phase: rawNode.data?.phase, provider: rawNode.data?.provider, modelId: rawNode.data?.modelId });
    return { node: rawNode, groups, conv: null, handoffMd, transcript, subagentRun: null, activeRunId: txRes?.activeRunId };
  }
  const res = await ctx.invokeIpc('quickChat:getTranscript', { conversationId: target.conversationId });
  const conv = res?.conversation || null;
  if (!conv) throw new Error(`Quick Chat conversation "${target.conversationId}" not found.`);
  return { node: null, groups: [], conv, handoffMd: '', transcript: Array.isArray(res?.transcript) ? res.transcript : [], subagentRun: null, activeRunId: res?.activeRunId };
}
