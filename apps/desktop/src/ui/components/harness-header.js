/** @fileoverview Matrix v3 single-row 40px Node Harness header with overflow menu. */
import { h } from './dom.js';
import { icon } from './icon.js';
import { mxButton, mxOverflowMenu, mxProviderChip, mxSandboxBadge, mxStatus } from './mx-primitives.js';
import { openPromoteProjectModal } from './promote-project-modal.js';

const PHASES = ['DESIGN', 'PLAN', 'EXECUTE', 'REVIEW'];

const fmtStats = (costUsd, tokens, extra) => {
  if (extra?.inputTokens || extra?.outputTokens) {
    return `In ${Number(extra.inputTokens || 0).toLocaleString()} · Out ${Number(extra.outputTokens || 0).toLocaleString()} · $${Number(costUsd || 0).toFixed(4)}`;
  }
  return `$${Number(costUsd || 0).toFixed(4)} · ${Number(tokens || 0).toLocaleString()} tok`;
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
  let curPhase = d.phase || node?.phase || 'DESIGN';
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
        else if (!isProj && conv?.id) await ctx.invokeIpc('impromptu:update', { conversationId: conv.id, title: next });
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

  const statsEl = h('span', { className: 'harness-stats', title: 'Turn cost and tokens' }, fmtStats(costUsd, totalTokens, opts));
  const left = h('div', { className: 'harness-header-left' }, backBtn, titleIn, modelChip, orchBadge, folderChip, mxSandboxBadge(ctx?.state?.settings?.sandboxMode === 'TIER2_CONTAINER' ? 'container' : 'kernel'));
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
      syncStats: (c, t, ex) => { statsEl.textContent = fmtStats(c, t, ex); },
      syncModel: (p, m, nextIsOrch) => { const next = mxProviderChip({ provider: p, modelId: m }, { modelLabel: m || 'default' }); modelChip.replaceWith(next); modelChip = next; if (orchBadge && nextIsOrch !== undefined) orchBadge.hidden = !nextIsOrch; },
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
      isProj ? { label: `Phase: ${curPhase} (cycle)`, icon: 'layout', onSelect: () => { curPhase = PHASES[(PHASES.indexOf(curPhase) + 1) % PHASES.length]; void applyPatch({ phase: curPhase }); } } : null,
      isProj ? { label: isTemp ? 'Mark permanent' : 'Mark temporary', icon: 'pin', onSelect: () => { isTemp = !isTemp; void applyPatch({ isTemporary: isTemp }); } } : null,
      { label: isArchived ? 'Restore' : 'Archive', icon: 'archive-action', onSelect: () => { void onToggleArchive?.(); } },
      { label: 'Delete', icon: 'delete', danger: true, onSelect: () => { void onDelete?.(); } },
    ],
  }));

  const header = h('header', { className: 'harness-header' }, left, right);
  return {
    el: header,
    syncStats: (c, t, ex) => { statsEl.textContent = fmtStats(c, t, ex); },
    syncModel: (p, m, nextIsOrch) => { const next = mxProviderChip({ provider: p, modelId: m }, { modelLabel: m || 'default' }); modelChip.replaceWith(next); modelChip = next; if (orchBadge && nextIsOrch !== undefined) orchBadge.hidden = !nextIsOrch; },
    syncArchived: (archAt) => { isArchived = Boolean(archAt); },
    syncWorkingDir,
    syncSubAgent: () => {},
    setDrawerOpen: (open) => { drawerBtn?.setAttribute('aria-expanded', String(Boolean(open))); },
    setBrowserOpen: (open) => { browserOpen = Boolean(open); },
  };
}
