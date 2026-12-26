/** @fileoverview Matrix v3 single-row 40px Node Harness header with overflow menu. */
import { h } from '../core/dom.js';
import { icon } from '../core/icon.js';
import { mxButton, mxOverflowMenu, mxProviderChip, mxSandboxBadge, mxStatus } from '../core/mx-primitives.js';
import { openPromoteProjectModal } from '../modals/promote-project-modal.js';
import { openConversationExportModal } from './conversation-export-modal.js';
import { mountModal } from '../modals/workspace-modals.js';

const PHASES = ['DESIGN', 'PLAN', 'EXECUTE', 'REVIEW'];
const normTag = (raw) => String(raw || '').replace(/\s+/g, ' ').trim().toUpperCase().slice(0, 24);

const cachePct = (extra) => (Number(extra?.cachedReadTokens) > 0 && Number(extra?.inputTokens) > 0 ? Math.min(100, Math.round((Number(extra.cachedReadTokens) / Number(extra.inputTokens)) * 100)) : null);

const fmtStats = (costUsd, tokens, extra) => {
  const pct = cachePct(extra);
  const cacheSuffix = pct !== null ? ` · ${pct}% cache` : '';
  if (extra?.inputTokens || extra?.outputTokens) {
    return `In ${Number(extra.inputTokens || 0).toLocaleString()} · Out ${Number(extra.outputTokens || 0).toLocaleString()} · $${Number(costUsd || 0).toFixed(4)}${cacheSuffix}`;
  }
  return `$${Number(costUsd || 0).toFixed(4)} · ${Number(tokens || 0).toLocaleString()} tok${cacheSuffix}`;
};

const fmtStatsTitle = (costUsd, tokens, extra) => {
  const cr = Number(extra?.cachedReadTokens || 0), cw = Number(extra?.cachedWriteTokens || 0), pct = cachePct(extra);
  const base = `Cost $${Number(costUsd || 0).toFixed(6)} · Total ${Number(tokens || 0).toLocaleString()} tok`;
  if (cr > 0 || cw > 0) return `${base} · Cached read ${cr.toLocaleString()}${cw > 0 ? ` · write ${cw.toLocaleString()}` : ''}${pct !== null ? ` (${pct}% cache hit)` : ''}`;
  return `${base} (turn cost and tokens)`;
};

/** Builds the single-row 40px Node Harness header bar. */
export function buildHarnessHeader(opts) {
  const { mode, title, provider, modelId, isOrchestrator = false, costUsd, totalTokens, node, conv, ctx, subagentRun } = opts;
  const { onBack, onRename, onNodePatch, onToggleDrawer, onToggleBrowser, onPromote, onToggleArchive, onDelete, onCancelSubAgent, onRevertSubAgent } = opts;
  const isProj = mode === 'project';
  const isSub = Boolean(subagentRun);
  const d = node?.data || {};
  let savedTitle = String(title || (isProj ? d.label || d.title || node?.id : conv?.title) || 'Untitled');
  let savingTitle = null;
  let curPhase = normTag(d.phase || node?.phase || 'DESIGN') || 'DESIGN';
  let curStatus = String(d.status || node?.status || 'IDLE').toUpperCase();
  let isTemp = Boolean(d.isTemporary ?? node?.isTemporary);
  let isArchived = Boolean(d.archivedAt || conv?.archivedAt);

  const backBtn = h('button', {
    className: 'mx-icon-btn', type: 'button',
    title: isSub ? 'Back to parent' : isProj ? 'Back to graph' : 'Back to home',
    'aria-label': isSub ? 'Back to parent' : isProj ? 'Back to graph' : 'Back to home',
    onClick: () => { void onBack?.(); },
  }, icon('chevron-left', { size: 16 }));

  const titleIn = h('input', {
    className: 'harness-title-in', type: 'text', value: savedTitle, disabled: isSub,
    'aria-label': 'Conversation title', placeholder: 'Conversation title',
  });
  const commitTitle = async () => {
    const next = titleIn.value.trim();
    if (!next) { titleIn.value = savedTitle; return; }
    if (next === savedTitle || next === savingTitle) return;
    const prev = savedTitle;
    savingTitle = next;
    try {
      if (ctx?.invokeIpc) {
        if (isProj && node?.id) await ctx.invokeIpc('conversation:updateNode', { nodeId: node.id, title: next });
        else if (!isProj && conv?.id) await ctx.invokeIpc('quickChat:update', { conversationId: conv.id, title: next });
      }
      savedTitle = next;
      await onRename?.(next);
      ctx?.showToast?.('Conversation title updated');
    } catch (err) {
      titleIn.value = prev; savedTitle = prev;
      ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
    } finally { savingTitle = null; }
  };
  titleIn.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); void commitTitle(); titleIn.blur(); }
    else if (ev.key === 'Escape') { titleIn.value = savedTitle; titleIn.blur(); }
  });
  titleIn.addEventListener('blur', () => { void commitTitle(); });

  let modelChip = mxProviderChip({ provider, modelId, upstreamProvider: d.upstreamProvider }, { modelLabel: modelId || 'default' });
  const orchBadge = !isSub ? h('span', { className: 'mx-tag', hidden: !isOrchestrator }, 'Orchestrator') : null;
  const folderChip = !isProj && !isSub ? h('span', { className: 'mx-sandbox-badge harness-folder-chip', hidden: true }) : null;
  const syncWorkingDir = (dir) => {
    if (!folderChip) return;
    const trimmed = String(dir || '').trim();
    if (!trimmed) { folderChip.hidden = true; return; }
    const base = trimmed.split(/[\\/]+/).filter(Boolean).pop() || trimmed;
    folderChip.replaceChildren(icon('folder', { size: 16 }), base);
    folderChip.title = trimmed;
    folderChip.hidden = false;
  };
  if (folderChip && conv?.workingDir) syncWorkingDir(conv.workingDir);

  const statsEl = h('span', { className: 'harness-stats', title: fmtStatsTitle(costUsd, totalTokens, opts) }, fmtStats(costUsd, totalTokens, opts));
  let phaseSel = null;
  if (isProj && !isSub) {
    const rebuildPhaseOpts = () => {
      const custom = Array.isArray(ctx?.state?.customPhases) ? ctx.state.customPhases : [];
      const allTags = [...new Set([...PHASES, ...custom, curPhase].filter(Boolean))];
      phaseSel.replaceChildren(
        ...allTags.map((t) => h('option', { value: t }, t)),
        h('option', { value: '__add__' }, '+ Custom tag…'),
      );
      phaseSel.value = curPhase;
    };
    phaseSel = h('select', { className: 'mx-select harness-phase-select', 'aria-label': 'Conversation tag', title: 'Conversation tag' });
    rebuildPhaseOpts();
    phaseSel.addEventListener('change', () => {
      if (phaseSel.value === '__add__') {
        phaseSel.value = curPhase;
        mountModal('New Custom Tag', false, (mBody, close) => {
          const inp = h('input', { className: 'mx-input', type: 'text', placeholder: 'e.g. SPIKE, BUGFIX, DOCS', maxLength: 24 });
          const form = h('form', { className: 'view-stack' },
            h('label', { className: 'mx-field-label' }, 'Tag name (max 24 chars)'), inp,
            h('div', { className: 'mx-dialog-foot' },
              h('button', { className: 'mx-btn mx-btn--ghost', type: 'button', onClick: close }, 'Cancel'),
              h('button', { className: 'mx-btn mx-btn--primary', type: 'submit' }, 'Add tag'),
            ),
          );
          form.addEventListener('submit', (ev) => {
            ev.preventDefault();
            const tag = normTag(inp.value);
            if (!tag) return;
            if (ctx?.state) {
              const cur = Array.isArray(ctx.state.customPhases) ? ctx.state.customPhases : [];
              if (!PHASES.includes(tag) && !cur.includes(tag)) ctx.state.customPhases = [...cur, tag];
            }
            curPhase = tag;
            rebuildPhaseOpts();
            close();
            void applyPatch({ phase: tag });
          });
          mBody.append(form);
        });
        return;
      }
      curPhase = normTag(phaseSel.value) || 'DESIGN';
      void applyPatch({ phase: curPhase });
    });
  }
  const left = h('div', { className: 'harness-header-left' }, backBtn, titleIn, modelChip, orchBadge, phaseSel, folderChip, mxSandboxBadge(ctx?.state?.settings?.sandboxMode === 'TIER2_CONTAINER' ? 'container' : 'kernel'));
  const right = h('div', { className: 'harness-header-right' }, statsEl);

  let drawerBtn = null, browserOpen = false;
  const applyPatch = async (patch) => {
    try {
      if (ctx?.invokeIpc && node?.id) await ctx.invokeIpc('conversation:updateNode', { nodeId: node.id, ...patch });
      await onNodePatch?.(patch);
      ctx?.showToast?.('Node settings updated');
    } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
  };

  if (isSub) {
    const stWrap = h('span', null, mxStatus(subagentRun?.reverted ? 'ARCHIVED' : subagentRun?.status || 'RUNNING'));
    const cancelBtn = mxButton({ label: 'Cancel', variant: 'danger', size: 'sm', onClick: () => { void onCancelSubAgent?.(false); } });
    const cancelRevBtn = mxButton({ label: 'Cancel & revert', variant: 'danger', size: 'sm', onClick: () => { void onCancelSubAgent?.(true); } });
    const revertBtn = mxButton({ label: 'Revert changes', size: 'sm', iconName: 'rollback', onClick: () => { void onRevertSubAgent?.(); } });
    drawerBtn = mxButton({ label: 'Inspector', size: 'sm', iconName: 'inspector-toggle', onClick: () => onToggleDrawer?.() });
    const syncSubAgent = (run) => {
      if (!run) return;
      const st = run.reverted ? 'REVERTED' : String(run.status || 'RUNNING').toUpperCase();
      stWrap.replaceChildren(mxStatus(st));
      const isRun = st === 'RUNNING';
      cancelBtn.hidden = !isRun;
      cancelRevBtn.hidden = !isRun;
      revertBtn.hidden = isRun || Boolean(run.reverted) || !Array.isArray(run.editedFiles) || run.editedFiles.length === 0;
    };
    syncSubAgent(subagentRun);
    right.append(stWrap, cancelBtn, cancelRevBtn, revertBtn, drawerBtn);
    const header = h('header', { className: 'harness-header' }, left, right);
    return {
      el: header,
      syncStats: (c, t, ex) => { statsEl.textContent = fmtStats(c, t, ex); statsEl.title = fmtStatsTitle(c, t, ex); },
      syncModel: (p, m, nextIsOrch) => { const next = mxProviderChip({ provider: p, modelId: m }, { modelLabel: m || 'default' }); if (typeof modelChip.replaceWith === 'function') modelChip.replaceWith(next); else modelChip.parentNode?.replaceChild?.(next, modelChip); modelChip = next; if (orchBadge && nextIsOrch !== undefined) orchBadge.hidden = !nextIsOrch; },
      syncArchived: () => {},
      syncWorkingDir,
      syncSubAgent,
      setDrawerOpen: (open) => { drawerBtn?.setAttribute('aria-expanded', String(Boolean(open))); },
      setBrowserOpen: (open) => { browserOpen = Boolean(open); },
    };
  }

  if (!isProj) {
    right.append(mxButton({ label: 'Promote to project', variant: 'primary', size: 'sm', onClick: () => (onPromote ? onPromote() : openPromoteProjectModal(ctx, conv)) }));
  }
  drawerBtn = mxButton({ label: 'Inspector', size: 'sm', iconName: 'inspector-toggle', onClick: () => onToggleDrawer?.() });
  right.append(drawerBtn);

  right.append(mxOverflowMenu({
    triggerLabel: 'Node actions',
    items: [
      { label: browserOpen ? 'Hide browser preview' : 'Browser preview', icon: 'browser', onSelect: () => onToggleBrowser?.() },
      isProj ? { label: 'Automations', icon: 'automation', onSelect: () => ctx?.openAutomationsModal?.(node?.id) } : null,
      { label: 'Export conversation…', icon: 'export', onSelect: () => openConversationExportModal(ctx, { mode, node, conv }) },
      isProj ? { label: curStatus === 'COMPLETED' ? 'Reopen conversation' : 'Mark completed', icon: 'done', onSelect: () => { curStatus = curStatus === 'COMPLETED' ? 'IDLE' : 'COMPLETED'; void applyPatch({ status: curStatus }); } } : null,
      isProj ? { label: isTemp ? 'Mark permanent' : 'Mark temporary', icon: 'pin', onSelect: () => { isTemp = !isTemp; void applyPatch({ isTemporary: isTemp }); } } : null,
      { label: isArchived ? 'Restore' : 'Archive', icon: 'archive-action', onSelect: () => { void onToggleArchive?.(); } },
      { label: 'Delete', icon: 'delete', danger: true, onSelect: () => { void onDelete?.(); } },
    ],
  }));

  const header = h('header', { className: 'harness-header' }, left, right);
  return {
    el: header,
    syncStats: (c, t, ex) => { statsEl.textContent = fmtStats(c, t, ex); statsEl.title = fmtStatsTitle(c, t, ex); },
    syncModel: (p, m, nextIsOrch) => { const next = mxProviderChip({ provider: p, modelId: m }, { modelLabel: m || 'default' }); if (typeof modelChip.replaceWith === 'function') modelChip.replaceWith(next); else modelChip.parentNode?.replaceChild?.(next, modelChip); modelChip = next; if (orchBadge && nextIsOrch !== undefined) orchBadge.hidden = !nextIsOrch; },
    syncArchived: (archAt) => { isArchived = Boolean(archAt); },
    syncWorkingDir,
    syncSubAgent: () => {},
    setDrawerOpen: (open) => { drawerBtn?.setAttribute('aria-expanded', String(Boolean(open))); },
    setBrowserOpen: (open) => { browserOpen = Boolean(open); },
  };
}
