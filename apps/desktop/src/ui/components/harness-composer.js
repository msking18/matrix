/** @fileoverview Auto-growing Node Harness composer with inline `@` mentions, `/` actions, Ctrl+V paste, and Stop abort. */
import { createComposerPalette } from './composer-palette.js';
import { renderComposerChips } from './harness-composer-chips.js';
import { buildThinkingSelect, mk, readAttachmentFile } from './harness-composer-helpers.js';
import { buildInlineMentionToken, hydrateDraftInlineMentions, syncComposerHighlightBackdrop } from './harness-composer-mentions.js';
import { submitComposerWithMcpSlash } from './composer-slash-mcp.helper.js';
import { clearHarnessDraft, loadHarnessDraft, saveHarnessDraft, saveLastModelSelection } from './harness-draft-store.js';
import { buildStreamingConcurrencyControls, normalizePastedFile } from './harness-concurrency.js';

/** Builds the full-viewport Node Harness prompt composer with inline `@` highlights and clipboard paste. */
export function buildHarnessComposer({ mode, draftKey, ctx, isStreamingRef, onSubmit, onAbort, onSlashCommand, onPersistPrefs }) {
  const isProj = mode === 'project';
  const filesSet = new Set(), foldersSet = new Set(), skillsSet = new Set(), mcpSet = new Set();
  let attachments = [], disposed = false, blurTimer = null, orchestrateEnabled = false;
  if (ctx?.state?.customizations && !ctx.state.skills?.length) {
    ctx.state.skills = ctx.state.customizations.skills || [];
    ctx.state.mcpServers = ctx.state.customizations.mcpServers || ctx.state.mcpServers || [];
  }

  const form = mk('form', 'harness-composer');
  const topRow = mk('div', 'harness-composer-row');
  const controls = mk('div', null, null, null, { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', minWidth: '0' });

  const fileInput = mk('input', null, null, { type: 'file', multiple: true, hidden: true, 'aria-label': 'Attach local files' });
  const attachBtn = mk('button', 'btn btn-sm', '📎 Attach', { type: 'button', title: 'Attach or paste (Ctrl+V) local file or image' });
  attachBtn.addEventListener('click', () => fileInput.click());

  const insertTrigger = (ch) => {
    clearTimeout(blurTimer);
    const pos = textarea.selectionStart ?? textarea.value.length;
    const before = textarea.value.slice(0, pos), after = textarea.value.slice(pos);
    const pad = before.length > 0 && !/\s$/.test(before) ? ' ' : '';
    textarea.value = `${before}${pad}${ch}${after}`;
    const nextPos = before.length + pad.length + ch.length;
    textarea.focus(); textarea.setSelectionRange(nextPos, nextPos);
    autoGrow(); syncStreaming(); palette.refresh();
  };
  const atHintBtn = mk('button', 'btn btn-sm btn-ghost mono', '@ Mention', { type: 'button', title: 'Mention workspace files, folders, skills, or MCP servers (@)' });
  atHintBtn.addEventListener('mousedown', (ev) => ev.preventDefault());
  atHintBtn.addEventListener('click', () => insertTrigger('@'));
  const slashHintBtn = mk('button', 'btn btn-sm btn-ghost mono', '/ Actions', { type: 'button', title: 'Run commands, skills, or automations (/)' });
  slashHintBtn.addEventListener('mousedown', (ev) => ev.preventDefault());
  slashHintBtn.addEventListener('click', () => insertTrigger('/'));
  const thinkSel = buildThinkingSelect();
  const orchModel = ctx?.state?.orchestration?.orchestrator?.modelId || ctx?.state?.settings?.orchestration?.orchestrator?.modelId || 'same as chat';
  const orchBtn = mk('button', 'btn btn-sm orch-toggle-btn mono', '⚡ Orchestrate: OFF', { type: 'button', title: `Two-tier Orchestrator planning pass (${orchModel})` });
  const setOrchestrate = (on) => { orchestrateEnabled = Boolean(on); orchBtn.className = `btn btn-sm orch-toggle-btn${orchestrateEnabled ? ' is-active' : ''} mono`; orchBtn.textContent = orchestrateEnabled ? '⚡ Orchestrate: ON' : '⚡ Orchestrate: OFF'; orchBtn.setAttribute('aria-pressed', String(orchestrateEnabled)); };
  setOrchestrate(false); orchBtn.addEventListener('click', () => { setOrchestrate(!orchestrateEnabled); onPersistPrefs?.({ orchestrateEnabled }); });

  const confEnabled = ctx?.state?.settings?.confidenceGateEnabled ?? true;
  const confDefault = Number(ctx?.state?.settings?.confidenceThresholdPct ?? 95);
  const confBadge = mk('span', `badge ${confEnabled ? 'badge-openai' : ''} mono`, confEnabled ? `Gate ${confDefault}%` : 'Gate OFF', null, { fontSize: '10px', marginLeft: 'auto' });
  const confIn = mk('input', 'input mono', null, { type: 'number', min: '0', max: '100', value: '', placeholder: 'Auto', title: 'Leave blank for agent Step 0 self-assessment, or enter 0-100 to override', 'aria-label': 'Confidence %' }, { width: '62px', padding: '3px 6px', fontSize: '11px' });
  const confLbl = mk('label', 'muted mono', null, null, { display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '11px' });
  confLbl.append(mk('span', null, 'Confidence %'), confIn);

  controls.append(attachBtn, fileInput, atHintBtn, slashHintBtn, thinkSel, orchBtn);
  topRow.append(controls, confBadge, confLbl);

  const chipRow = mk('div', 'wb-chip-row', null, null, { display: 'none' });
  const persistDraft = () => { if (draftKey) saveHarnessDraft(draftKey, { prompt: textarea.value, thinkingLevel: thinkSel.value, confidencePct: confIn.value, attachments }); };
  const drawChips = () => { renderComposerChips(chipRow, { attachments, workspaceId: ctx?.state?.workspaceId, onChange: () => { drawChips(); syncStreaming(); persistDraft(); } }); };

  const bottomRow = mk('div', null, null, null, { display: 'flex', alignItems: 'flex-end', gap: '8px' });
  const inputWrap = mk('div', 'composer-input-wrap');
  const editorBox = mk('div', 'composer-editor-box');
  const backdrop = mk('div', 'composer-highlight-backdrop', null, { 'aria-hidden': 'true' });
  const sendKeyHint = ctx?.state?.settings?.composerSendKey === 'enter' ? 'Enter to send' : 'Ctrl/Cmd+Enter to send';
  const textarea = mk('textarea', 'textarea composer-textarea', null, {
    rows: 2, 'aria-label': 'Harness prompt',
    placeholder: isProj
      ? `Prompt this node... @ mentions · / actions · Ctrl+V paste images/files (${sendKeyHint})`
      : `Ask anything in Impromptu mode... @ mentions · / actions · Ctrl+V paste (${sendKeyHint})`,
  });

  const syncBackdrop = () => syncComposerHighlightBackdrop(backdrop, textarea);
  const autoGrow = () => {
    textarea.style.height = 'auto';
    const h = `${Math.min(200, Math.max(48, textarea.scrollHeight))}px`;
    textarea.style.height = h;
    backdrop.style.height = h;
    syncBackdrop();
  };
  const stripTrigger = (trig, replacement = '') => {
    textarea.value = `${textarea.value.slice(0, trig.start)}${replacement}${textarea.value.slice(trig.end)}`;
    const caret = trig.start + replacement.length;
    textarea.focus(); textarea.setSelectionRange(caret, caret);
    autoGrow(); syncStreaming();
  };

  const palette = createComposerPalette({
    textarea, mode, ctx,
    onPick: (item, trig) => {
      const inlineTok = buildInlineMentionToken(item);
      if (inlineTok) { stripTrigger(trig, inlineTok); return; }
      if (item.kind === 'auto') { stripTrigger(trig, `/auto:${item.id} `); return; }
      if (item.kind === 'mcp-prompt') { stripTrigger(trig, `${item.label} `); return; }
      if (item.kind === 'cmd') {
        if (item.id === 'skill') { stripTrigger(trig, '@skill:'); palette.refresh(); return; }
        if (item.id === 'clear') { resetInputs(); return; }
        if (item.id === 'branch') { stripTrigger(trig, '/branch '); return; }
        stripTrigger(trig, '');
        void onSlashCommand?.({ command: item.id, args: '' });
      }
    },
  });

  const submitBtn = mk('button', 'btn btn-primary', 'Send ⚡', { type: 'submit', disabled: true }, { flexShrink: '0', minHeight: '42px', padding: '0 16px' });
  const concCtrl = buildStreamingConcurrencyControls({ mk, onFollowupSubmit: (cMode) => triggerSubmit(cMode) });
  editorBox.append(backdrop, textarea);
  inputWrap.append(palette.el, editorBox);
  bottomRow.append(inputWrap, concCtrl.modeSel, concCtrl.followupBtn, submitBtn);

  const syncStreaming = () => {
    const streaming = Boolean(isStreamingRef?.current);
    const hasContent = textarea.value.trim().length > 0 || attachments.length > 0;
    submitBtn.className = streaming ? 'btn btn-danger' : 'btn btn-primary';
    submitBtn.textContent = streaming ? 'Stop ⏹' : 'Send ⚡';
    submitBtn.disabled = streaming ? false : !hasContent;
    concCtrl.sync(streaming, hasContent);
  };
  const resetInputs = () => {
    textarea.value = ''; autoGrow(); palette.hide();
    filesSet.clear(); foldersSet.clear(); skillsSet.clear(); mcpSet.clear(); attachments = [];
    drawChips(); syncStreaming(); clearHarnessDraft(draftKey);
  };
  const setDraft = (draft) => {
    filesSet.clear(); foldersSet.clear(); skillsSet.clear(); mcpSet.clear();
    textarea.value = hydrateDraftInlineMentions(draft);
    attachments = Array.isArray(draft?.attachments) ? [...draft.attachments] : [];
    autoGrow(); drawChips(); syncStreaming(); textarea.focus();
  };
  const syncThinking = (supportsThinking, level) => {
    thinkSel.disabled = !supportsThinking;
    thinkSel.title = supportsThinking ? 'Thinking / Reasoning effort' : 'Model does not advertise thinking controls';
    if (level && [...thinkSel.options].some((o) => o.value === level)) thinkSel.value = level;
  };

  const addLocalFiles = async (fileList, fromPaste = false) => {
    for (let i = 0; i < fileList.length; i += 1) {
      try {
        const f = fromPaste ? normalizePastedFile(fileList[i], i) : fileList[i];
        const att = await readAttachmentFile(f);
        attachments = [...attachments.filter((a) => !(a.name === att.name && a.sizeBytes === att.sizeBytes)), att];
      } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
    }
    if (!disposed) { drawChips(); syncStreaming(); }
  };

  fileInput.addEventListener('change', () => { const picked = Array.from(fileInput.files || []); fileInput.value = ''; void addLocalFiles(picked, false); });
  textarea.addEventListener('paste', (ev) => {
    const cd = ev.clipboardData;
    if (!cd) return;
    const files = [];
    for (const item of Array.from(cd.items || [])) { if (item.kind === 'file') { const f = item.getAsFile(); if (f) files.push(f); } }
    if (!files.length && cd.files?.length) files.push(...Array.from(cd.files));
    if (!files.length) return;
    if (!cd.getData('text/plain')) ev.preventDefault();
    void addLocalFiles(files, true);
  });

  const triggerSubmit = (concurrencyMode) => {
    if (isStreamingRef?.current && !concurrencyMode) { void onAbort?.(); return; }
    const rawPrompt = textarea.value.trim();
    if (!rawPrompt && !attachments.length) return;
    const prompt = rawPrompt || 'Analyze the attached image(s)/file(s).';
    const cmdMatch = prompt.match(/^\/(clear|compact|branch|archive|model|skill)(?:\s+(.*))?$/i);
    if (cmdMatch) {
      const cmd = cmdMatch[1].toLowerCase(), args = (cmdMatch[2] || '').trim();
      if (cmd === 'clear') { resetInputs(); return; }
      if (cmd === 'skill' && args) { textarea.value = `@skill:${args} `; autoGrow(); syncStreaming(); return; }
      resetInputs(); void onSlashCommand?.({ command: cmd, args }); return;
    }
    submitComposerWithMcpSlash({ prompt, concurrencyMode, confIn, thinkSel, orchestrate: orchestrateEnabled, mentionsArgs: { filesSet, foldersSet, skillsSet, mcpSet }, attachments, ctx, onSubmit });
  };

  const onTextUpdate = () => { clearTimeout(blurTimer); autoGrow(); syncStreaming(); palette.refresh(); persistDraft(); };
  thinkSel.addEventListener('change', () => {
    if (ctx?.state) { ctx.state.thinkingLevel = thinkSel.value; saveLastModelSelection(ctx.state); }
    const topThink = typeof document !== 'undefined' ? document.getElementById('topbar-thinking-select') : null;
    if (topThink && !topThink.disabled) topThink.value = thinkSel.value;
    onPersistPrefs?.({ thinkingLevel: thinkSel.value }); persistDraft();
  });
  confIn.addEventListener('input', persistDraft); textarea.addEventListener('input', onTextUpdate); textarea.addEventListener('change', onTextUpdate); textarea.addEventListener('scroll', syncBackdrop); textarea.addEventListener('keyup', syncStreaming);
  textarea.addEventListener('focus', () => clearTimeout(blurTimer)); textarea.addEventListener('click', () => palette.refresh());
  textarea.addEventListener('blur', () => { clearTimeout(blurTimer); blurTimer = setTimeout(() => { if (document.activeElement !== textarea) palette.hide(); }, 140); });
  textarea.addEventListener('keydown', (ev) => {
    if (palette.handleKeyDown(ev)) return;
    const isSend = ctx?.state?.settings?.composerSendKey === 'enter' ? (ev.key === 'Enter' && !ev.shiftKey) : ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter');
    if (isSend) { ev.preventDefault(); triggerSubmit(isStreamingRef?.current ? concCtrl.getMode() : undefined); }
  });
  form.addEventListener('submit', (ev) => { ev.preventDefault(); triggerSubmit(); });
  void ctx?.invokeIpc?.('customizations:getCatalog').then((cat) => { if (!disposed && cat && ctx?.state) { ctx.state.skills = cat.skills || []; ctx.state.mcpServers = cat.mcpServers || []; if (palette.isOpen()) palette.refresh(); } }).catch(() => {});
  if (isProj) void ctx?.invokeIpc?.('automation:list').then((list) => { if (!disposed && Array.isArray(list) && ctx?.state) ctx.state.automations = list; }).catch(() => {});
  form.append(topRow, chipRow, bottomRow);
  const savedDraft = loadHarnessDraft(draftKey);
  if (savedDraft) { textarea.value = savedDraft.prompt; thinkSel.value = savedDraft.thinkingLevel || 'auto'; confIn.value = savedDraft.confidencePct || ''; attachments = savedDraft.attachments || []; drawChips(); autoGrow(); }
  syncStreaming();
  return { el: form, syncStreaming, resetInputs, setDraft, syncThinking, setOrchestrate, focus: () => textarea.focus(), dispose: () => { disposed = true; palette.hide(); } };
}
