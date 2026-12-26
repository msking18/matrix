/** @fileoverview Matrix v3 auto-growing Node Harness composer with `@`/`/`, paste, and Stop/Queue/Steer. */
import { h } from '../core/dom.js';
import { icon } from '../core/icon.js';
import { mxButton } from '../core/mx-primitives.js';
import { createComposerPalette } from './composer-palette.js';
import { renderComposerChips } from './harness-composer-chips.js';
import { buildThinkingSelect, readAttachmentFile } from './harness-composer-helpers.js';
import { applyThinkingOptions, getSupportedThinkingLevels } from '../llm/thinking-levels.helper.js';
import { buildInlineMentionToken, hydrateDraftInlineMentions, syncComposerHighlightBackdrop } from './harness-composer-mentions.js';
import { submitComposerWithMcpSlash } from './composer-slash-mcp.helper.js';
import { clearHarnessDraft, loadHarnessDraft, saveHarnessDraft, saveLastModelSelection } from './harness-draft-store.js';
import { buildStreamingConcurrencyControls, normalizePastedFile } from './harness-concurrency.js';
import { mountLlmSwitcher } from '../llm/llm-switcher.js';
import { createComposerContextPill } from './harness-context-pill.js';

/** Builds the Matrix v3 Node Harness prompt composer. */
export function buildHarnessComposer({ mode, draftKey, ctx, isStreamingRef, onSubmit, onAbort, onSlashCommand, onPersistPrefs }) {
  const isProj = mode === 'project';
  const filesSet = new Set(), foldersSet = new Set(), skillsSet = new Set(), mcpSet = new Set();
  let attachments = [], disposed = false, blurTimer = null, orchestrateEnabled = false;
  if (ctx?.state?.customizations && !ctx.state.skills?.length) {
    ctx.state.skills = ctx.state.customizations.skills || [];
    ctx.state.mcpServers = ctx.state.customizations.mcpServers || ctx.state.mcpServers || [];
  }

  const fileInput = h('input', { type: 'file', multiple: true, hidden: true, 'aria-label': 'Attach local files' });
  const attachBtn = mxButton({ label: 'Attach', size: 'sm', iconName: 'attach', title: 'Attach or paste (Ctrl+V) file or image', onClick: () => fileInput.click() });
  const thinkSel = buildThinkingSelect();
  const resolveActiveOrch = () => {
    const orch = ctx?.state?.orchestration?.orchestrator || ctx?.state?.settings?.orchestration?.orchestrator;
    return orchestrateEnabled && orch?.provider && orch?.modelId ? orch : null;
  };
  const applyThinkingUi = (supportsThinking, level, provider, modelId) => {
    const opts = getSupportedThinkingLevels(provider || ctx?.state?.activeProvider, modelId || ctx?.state?.activeModelId, supportsThinking);
    applyThinkingOptions(thinkSel, opts, level, !supportsThinking);
    thinkSel.title = supportsThinking ? 'Thinking / Reasoning effort' : 'Model does not advertise thinking controls';
  };
  const syncActiveThinking = () => {
    const orch = resolveActiveOrch();
    const tProv = orch ? orch.provider : ctx?.state?.activeProvider;
    const tModel = orch ? orch.modelId : ctx?.state?.activeModelId;
    if (!tProv || !tModel) return;
    const tHit = (ctx?.state?.availableModels || []).find((m) => m.provider === tProv && m.modelId === tModel);
    applyThinkingUi(tHit ? tHit.supportsThinking !== false : true, orch ? (orch.thinkingLevel || 'auto') : (ctx?.state?.thinkingLevel || 'auto'), tProv, tModel);
  };
  const syncThinking = (supportsThinking, level, provider, modelId) => {
    if (resolveActiveOrch()) { syncActiveThinking(); return; }
    applyThinkingUi(supportsThinking, level, provider, modelId);
  };
  const orchModel = ctx?.state?.orchestration?.orchestrator?.modelId || ctx?.state?.settings?.orchestration?.orchestrator?.modelId || 'same as chat';
  const orchBtn = mxButton({
    label: 'Orchestrate: off', size: 'sm', iconName: 'swarm',
    title: `Run Orchestrator (${orchModel}) as Strict Coordinator`,
    onClick: () => { setOrchestrate(!orchestrateEnabled); onPersistPrefs?.({ orchestrateEnabled }); },
  });
  orchBtn.classList.add('orch-toggle-btn');

  const setOrchestrate = (on) => {
    orchestrateEnabled = Boolean(on);
    if (ctx?.state) ctx.state.orchestrateEnabled = orchestrateEnabled;
    orchBtn.setAttribute('aria-pressed', String(orchestrateEnabled));
    orchBtn.replaceChildren(icon('swarm', { size: 16 }), orchestrateEnabled ? 'Orchestrate: on' : 'Orchestrate: off');
    if (typeof window !== 'undefined') window.dispatchEvent?.(new CustomEvent('matrix:orchestrate-changed', { detail: { orchestrateEnabled } }));
    syncActiveThinking();
  };
  setOrchestrate(false);
  const onOrchestrationChanged = () => { if (!disposed) syncActiveThinking(); };
  if (typeof window !== 'undefined') window.addEventListener?.('matrix:orchestration-changed', onOrchestrationChanged);

  const ctxPill = createComposerContextPill({
    showCompact: isProj,
    onCompact: () => onSlashCommand?.({ command: 'compact', args: '' }),
    onChangeCapMode: (patch) => {
      if (ctx?.state) {
        const nextCaps = patch.modelContextCaps ? { ...(ctx.state.settings?.modelContextCaps || {}), ...patch.modelContextCaps } : undefined;
        if (nextCaps) for (const k of Object.keys(nextCaps)) if (nextCaps[k] == null) delete nextCaps[k];
        ctx.state.settings = { ...(ctx.state.settings || {}), ...patch, ...(nextCaps ? { modelContextCaps: nextCaps } : {}) };
      }
      ctx?.state?.syncHarnessContext?.();
      const ch = ctx?.state?.workspaceDir ? 'settings:updateProjectOverrides' : 'settings:updateGlobal';
      void ctx?.invokeIpc?.(ch, patch)?.then((snap) => {
        if (snap?.effective && ctx?.state) { ctx.state.settings = snap.effective; ctx.state.syncHarnessContext?.(); }
      })?.catch((e) => ctx?.showToast?.(e instanceof Error ? e.message : String(e), 'error'));
    },
  });
  const modelPickerMount = h('div', { className: 'llm-switcher-wrap' });
  const llmSwitcher = (ctx?.invokeIpc || ctx?.state) ? mountLlmSwitcher(modelPickerMount, ctx, { hideThinking: true }) : null;
  const topRow = h('div', { className: 'harness-composer-row' },
    h('div', { className: 'harness-composer-ctrl' }, modelPickerMount, attachBtn, fileInput, thinkSel, orchBtn),
    h('div', { className: 'harness-composer-ctrl' }, ctxPill.el),
  );

  const chipRow = h('div', { className: 'wb-chip-row harness-chip-row', dataset: { empty: 'true' } });
  let draftTimer = 0;
  const persistDraftNow = () => { clearTimeout(draftTimer); draftTimer = 0; if (draftKey) saveHarnessDraft(draftKey, { prompt: textarea.value, thinkingLevel: thinkSel.value, attachments }); ctxPill.update({ draftChars: textarea.value.length, thinkingLevel: thinkSel.value }); };
  // Debounced: synchronous localStorage writes on every keystroke block the main thread.
  const persistDraft = () => { if (!draftKey) { clearTimeout(draftTimer); draftTimer = setTimeout(() => { draftTimer = 0; ctxPill.update({ draftChars: textarea.value.length, thinkingLevel: thinkSel.value }); }, 300); return; } clearTimeout(draftTimer); draftTimer = setTimeout(persistDraftNow, 300); };
  const drawChips = () => {
    renderComposerChips(chipRow, { attachments, workspaceId: ctx?.state?.workspaceId, onChange: () => { drawChips(); syncStreaming(); persistDraft(); } });
    chipRow.dataset.empty = String(attachments.length === 0);
  };

  const backdrop = h('div', { className: 'composer-highlight-backdrop', 'aria-hidden': 'true' });
  const sendKeyHint = ctx?.state?.settings?.composerSendKey === 'enter' ? 'Enter to send' : 'Ctrl/Cmd+Enter to send';
  const textarea = h('textarea', {
    className: 'mx-textarea composer-textarea', rows: 1, 'aria-label': 'Harness prompt',
    placeholder: isProj ? `Prompt this node. Type @ for files, / for actions (${sendKeyHint})` : `Ask anything. Type @ for files, / for actions (${sendKeyHint})`,
  });

  const syncBackdrop = () => syncComposerHighlightBackdrop(backdrop, textarea);
  let lastHeightPx = '', prevTextLen = 0, growRaf = 0;
  const applyHeight = (px) => {
    if (px === lastHeightPx) return;
    lastHeightPx = px;
    textarea.style.height = px;
    backdrop.style.height = px;
    backdrop.scrollTop = textarea.scrollTop;
  };
  const autoGrow = (immediate = false) => {
    const val = textarea.value;
    const shrank = val.length < prevTextLen;
    prevTextLen = val.length;
    const measure = () => {
      growRaf = 0;
      if (disposed) return;
      if (!val) { applyHeight('36px'); return; }
      if (!shrank && lastHeightPx) {
        // Growing: read scrollHeight without collapsing to 'auto' (avoids full-page reflow on every keystroke).
        const cur = parseInt(lastHeightPx, 10) || 36;
        if (textarea.scrollHeight > cur) applyHeight(`${Math.min(200, textarea.scrollHeight)}px`);
        return;
      }
      if (shrank && lastHeightPx === '36px') return;
      textarea.style.height = 'auto';
      const px = `${Math.min(200, Math.max(36, textarea.scrollHeight))}px`;
      lastHeightPx = px;
      textarea.style.height = px;
      backdrop.style.height = px;
      backdrop.scrollTop = textarea.scrollTop;
    };
    if (immediate || typeof requestAnimationFrame !== 'function') {
      if (growRaf && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(growRaf); growRaf = 0; }
      measure();
    } else if (!growRaf) {
      growRaf = requestAnimationFrame(measure);
    }
    syncBackdrop();
  };
  const stripTrigger = (trig, replacement = '') => {
    textarea.value = `${textarea.value.slice(0, trig.start)}${replacement}${textarea.value.slice(trig.end)}`;
    const caret = trig.start + replacement.length;
    textarea.focus(); textarea.setSelectionRange(caret, caret); autoGrow(); syncStreaming();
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
        stripTrigger(trig, ''); void onSlashCommand?.({ command: item.id, args: '' });
      }
    },
  });

  const submitBtn = h('button', { className: 'mx-btn mx-btn--primary', type: 'submit', disabled: true }, icon('send', { size: 16 }), 'Send');
  const concCtrl = buildStreamingConcurrencyControls({ mk: (t, c, tx, p) => h(t, { className: c, ...p }, tx), onFollowupSubmit: (cMode) => triggerSubmit(cMode) });
  const editorBox = h('div', { className: 'composer-editor-box' }, backdrop, textarea);
  const inputWrap = h('div', { className: 'composer-input-wrap' }, palette.el, editorBox);
  const bottomRow = h('div', { className: 'harness-composer-bottom' }, inputWrap, concCtrl.modeSel, concCtrl.followupBtn, submitBtn);

  let lastStreamingState = null, lastHasContentState = null;
  const syncStreaming = () => {
    const streaming = Boolean(isStreamingRef?.current);
    const hasContent = textarea.value.trim().length > 0 || attachments.length > 0;
    if (streaming !== lastStreamingState) {
      lastStreamingState = streaming;
      submitBtn.className = streaming ? 'mx-btn mx-btn--danger' : 'mx-btn mx-btn--primary';
      submitBtn.replaceChildren(icon(streaming ? 'stop' : 'send', { size: 16 }), streaming ? 'Stop' : 'Send');
    }
    if (streaming !== lastStreamingState || hasContent !== lastHasContentState || submitBtn.disabled !== (streaming ? false : !hasContent)) {
      lastHasContentState = hasContent;
      submitBtn.disabled = streaming ? false : !hasContent;
      concCtrl.sync(streaming, hasContent);
    }
  };
  const resetInputs = () => {
    clearTimeout(draftTimer); draftTimer = 0;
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
    const cd = ev.clipboardData; if (!cd) return;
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
    submitComposerWithMcpSlash({ prompt, concurrencyMode, thinkSel, orchestrate: orchestrateEnabled, mentionsArgs: { filesSet, foldersSet, skillsSet, mcpSet }, attachments, ctx, onSubmit });
  };

  const onTextUpdate = () => { clearTimeout(blurTimer); autoGrow(); syncStreaming(); palette.refresh(); persistDraft(); };
  thinkSel.addEventListener('change', () => {
    const activeOrch = resolveActiveOrch();
    if (activeOrch) {
      const nextOrch = { ...activeOrch, thinkingLevel: thinkSel.value };
      if (typeof ctx?.state?.persistChatOrchestration === 'function') ctx.state.persistChatOrchestration('orchestrator', nextOrch);
      else {
        if (ctx?.state) ctx.state.orchestration = { ...(ctx.state.orchestration || ctx.state.settings?.orchestration || {}), orchestrator: nextOrch };
        void ctx?.invokeIpc?.(ctx?.state?.workspaceDir ? 'settings:updateProjectOverrides' : 'settings:updateGlobal', { orchestration: { orchestrator: nextOrch } })?.catch(() => {});
      }
      if (typeof window !== 'undefined') window.dispatchEvent?.(new CustomEvent('matrix:orchestration-changed', { detail: { roleTarget: 'orchestrator', next: nextOrch } }));
      persistDraft();
      return;
    }
    if (ctx?.state) { ctx.state.thinkingLevel = thinkSel.value; saveLastModelSelection(ctx.state); }
    const topThink = typeof document !== 'undefined' ? document.getElementById('topbar-thinking-select') : null;
    if (topThink && !topThink.disabled) topThink.value = thinkSel.value;
    onPersistPrefs?.({ thinkingLevel: thinkSel.value }); persistDraft();
  });
  textarea.addEventListener('input', onTextUpdate); textarea.addEventListener('change', onTextUpdate); textarea.addEventListener('scroll', syncBackdrop);
  textarea.addEventListener('focus', () => clearTimeout(blurTimer)); textarea.addEventListener('click', () => palette.refresh());
  textarea.addEventListener('blur', () => { clearTimeout(blurTimer); blurTimer = setTimeout(() => { if (document.activeElement !== textarea) palette.hide(); }, 140); });
  textarea.addEventListener('keydown', (ev) => {
    if (palette.handleKeyDown(ev)) return;
    const isSend = ctx?.state?.settings?.composerSendKey === 'enter' ? (ev.key === 'Enter' && !ev.shiftKey) : ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter');
    if (isSend) { ev.preventDefault(); triggerSubmit(isStreamingRef?.current ? concCtrl.getMode() : undefined); }
  });
  const form = h('form', { className: 'harness-composer', onSubmit: (ev) => { ev.preventDefault(); triggerSubmit(); } }, topRow, chipRow, bottomRow);
  void ctx?.invokeIpc?.('customizations:getCatalog').then((cat) => { if (!disposed && cat && ctx?.state) { ctx.state.skills = cat.skills || []; ctx.state.mcpServers = cat.mcpServers || []; if (palette.isOpen()) palette.refresh(); } }).catch(() => {});
  if (isProj) void ctx?.invokeIpc?.('automation:list').then((list) => { if (!disposed && Array.isArray(list) && ctx?.state) ctx.state.automations = list; }).catch(() => {});
  const savedDraft = loadHarnessDraft(draftKey);
  if (savedDraft) { textarea.value = savedDraft.prompt; thinkSel.value = savedDraft.thinkingLevel || 'auto'; attachments = savedDraft.attachments || []; drawChips(); autoGrow(); }
  syncStreaming();
  const insertMention = (filePath, isFolder = false) => {
    const clean = String(filePath || '').trim();
    if (!clean) return;
    const tok = `@${clean}${isFolder && !clean.endsWith('/') ? '/' : ''} `;
    const val = textarea.value;
    const start = Number.isInteger(textarea.selectionStart) ? textarea.selectionStart : val.length;
    const end = Number.isInteger(textarea.selectionEnd) ? textarea.selectionEnd : val.length;
    const lead = start > 0 && !/\s/.test(val[start - 1]) ? ' ' : '';
    textarea.value = `${val.slice(0, start)}${lead}${tok}${val.slice(end)}`;
    if (isFolder) foldersSet.add(clean); else filesSet.add(clean);
    const caret = start + lead.length + tok.length;
    textarea.focus(); textarea.setSelectionRange?.(caret, caret); autoGrow(); syncStreaming(); persistDraft();
  };
  return { el: form, syncStreaming, resetInputs, setDraft, insertMention, syncThinking, setOrchestrate, syncContextStats: (info) => ctxPill.update({ ...info, draftChars: textarea.value.length, thinkingLevel: thinkSel.value }), focus: () => textarea.focus(), dispose: () => { if (growRaf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(growRaf); if (draftTimer) persistDraftNow(); if (typeof window !== 'undefined') window.removeEventListener?.('matrix:orchestration-changed', onOrchestrationChanged); llmSwitcher?.dispose?.(); ctxPill.dispose(); disposed = true; palette.hide(); } };
}
