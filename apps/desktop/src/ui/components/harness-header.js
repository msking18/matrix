/** @fileoverview Full-viewport Node Harness header bar supporting Project DAG and Impromptu modes. */
import { openPromoteProjectModal } from './promote-project-modal.js';

const PHASES = ['DESIGN', 'PLAN', 'EXECUTE', 'REVIEW'];
const PROV_BADGE = {
  gemini: 'badge-gemini', anthropic: 'badge-anthropic', openai: 'badge-openai', openrouter: 'badge-openrouter',
  groq: 'badge-groq', deepseek: 'badge-deepseek', xai: 'badge-xai', mistral: 'badge-mistral', together: 'badge-together', cerebras: 'badge-cerebras',
};

const mk = (tag, cls, text, props, css) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (props) for (const [k, v] of Object.entries(props)) { if (k.startsWith('aria-')) n.setAttribute(k, String(v)); else n[k] = v; }
  if (css) Object.assign(n.style, css);
  return n;
};

const mkSel = (items, value, ariaLabel) => {
  const sel = mk('select', 'select select-inline', null, { 'aria-label': ariaLabel }, { minWidth: '104px' });
  for (const [val, label] of items) sel.appendChild(mk('option', null, label, { value: val }));
  sel.value = items.some(([v]) => v === value) ? value : items[0]?.[0] ?? '';
  return sel;
};

const fmtStats = (costUsd, tokens, extra) => {
  if (extra?.inputTokens || extra?.outputTokens) {
    return `In ${Number(extra.inputTokens || 0).toLocaleString()} ($${Number(extra.inputCostUsd || 0).toFixed(4)}) · Out ${Number(extra.outputTokens || 0).toLocaleString()} ($${Number(extra.outputCostUsd || 0).toFixed(4)}) · $${Number(costUsd || 0).toFixed(4)}`;
  }
  return `$${Number(costUsd || 0).toFixed(4)} · ${Number(tokens || 0).toLocaleString()} tok`;
};

/**
 * Builds the top header strip for the full-viewport shared Node Harness view.
 * @param {Record<string, any>} opts Header configuration and event callbacks.
 * @returns {{ el: HTMLElement, syncStats: Function, syncModel: Function, syncArchived: Function, setDrawerOpen: Function }}
 */
export function buildHarnessHeader(opts) {
  const { mode, title, provider, modelId, costUsd, totalTokens, node, groups, conv, ctx, subagentRun } = opts;
  const { onBack, onRename, onNodePatch, onToggleDrawer, onToggleBrowser, onPromote, onToggleArchive, onDelete, onCancelSubAgent, onRevertSubAgent } = opts;
  const isProj = mode === 'project';
  const isSub = Boolean(subagentRun);
  const d = node?.data || {};
  let savedTitle = String(title || (isProj ? d.label || d.title || node?.id : conv?.title) || 'Untitled');
  let savingTitle = null;

  const header = mk('header', 'harness-header');
  const left = mk('div', 'harness-header-left');
  const right = mk('div', 'harness-header-right');

  const backBtn = mk('button', 'btn btn-sm btn-ghost', isSub ? '← Back to Parent' : isProj ? '← Back to Graph' : '← Back to Launchpad', { type: 'button' });
  backBtn.addEventListener('click', () => { void onBack?.(); });

  const titleIn = mk('input', 'input', null, {
    type: 'text',
    value: savedTitle,
    disabled: isSub,
    'aria-label': 'Conversation title',
    placeholder: 'Conversation title...',
  }, { width: '215px', minWidth: '140px', maxWidth: '280px', padding: '4px 8px', fontSize: '13px', fontWeight: '600' });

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
      titleIn.value = prev;
      savedTitle = prev;
      ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      savingTitle = null;
    }
  };
  titleIn.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); void commitTitle(); titleIn.blur(); }
    else if (ev.key === 'Escape') { titleIn.value = savedTitle; titleIn.blur(); }
  });
  titleIn.addEventListener('blur', () => { void commitTitle(); });

  const modeBadge = mk('span', `badge ${isSub ? 'badge-gemini' : isProj ? 'badge-gold' : 'badge-openrouter'} mono`, isSub ? `SUB-AGENT · ${subagentRun.role || 'worker'}` : isProj ? 'PROJECT NODE' : 'IMPROMPTU · SANDBOXED');
  const modelChip = mk('span', `badge ${PROV_BADGE[provider] || 'badge-local'} mono`, `${provider || 'gemini'} / ${modelId || 'default'}`);
  const folderChip = !isProj && !isSub ? mk('span', 'badge mono', '', null, { display: 'none' }) : null;
  const syncWorkingDir = (dir) => {
    if (!folderChip) return;
    const d = String(dir || '').trim();
    if (!d) { folderChip.style.display = 'none'; return; }
    const base = d.split(/[\\/]+/).filter(Boolean).pop() || d;
    folderChip.textContent = `📁 ${base}`; folderChip.title = d; folderChip.style.display = '';
  };
  if (folderChip && conv?.workingDir) syncWorkingDir(conv.workingDir);
  left.append(backBtn, titleIn, modeBadge, modelChip, ...(folderChip ? [folderChip] : []));

  const browserBtn = mk('button', 'btn btn-sm', '🌐 Browser', { type: 'button', 'aria-expanded': 'false', title: 'Toggle Live Browser Preview' });
  browserBtn.addEventListener('click', () => { onToggleBrowser?.(); });
  const statsChip = mk('span', 'badge mono', fmtStats(costUsd, totalTokens, opts), { title: 'Turn Cost & Token Usage' });
  right.append(statsChip, browserBtn);

  let drawerBtn = null, archBtn = null, subChip = null, cancelBtn = null, cancelRevBtn = null, revertBtn = null;
  const syncSubAgent = (run) => {
    if (!subChip || !run) return;
    const st = run.reverted ? 'REVERTED' : String(run.status || 'RUNNING').toUpperCase();
    subChip.className = `badge ${st === 'COMPLETED' ? 'badge-openai' : (st === 'FAILED' || st === 'ABORTED') ? 'badge-danger' : st === 'REVERTED' ? '' : 'badge-gold'} mono`;
    subChip.textContent = st;
    const isRun = st === 'RUNNING';
    cancelBtn.style.display = isRun ? '' : 'none';
    cancelRevBtn.style.display = isRun ? '' : 'none';
    revertBtn.style.display = !isRun && !run.reverted && Array.isArray(run.editedFiles) && run.editedFiles.length > 0 ? '' : 'none';
  };

  if (isSub) {
    subChip = mk('span', 'badge mono', '');
    cancelBtn = mk('button', 'btn btn-sm btn-danger', 'Cancel', { type: 'button' });
    cancelBtn.addEventListener('click', () => { void onCancelSubAgent?.(false); });
    cancelRevBtn = mk('button', 'btn btn-sm btn-danger', 'Cancel & Revert', { type: 'button' });
    cancelRevBtn.addEventListener('click', () => { void onCancelSubAgent?.(true); });
    revertBtn = mk('button', 'btn btn-sm', 'Revert Changes ↩', { type: 'button' });
    revertBtn.addEventListener('click', () => { void onRevertSubAgent?.(); });
    drawerBtn = mk('button', 'btn btn-sm', '◧ Inspector', { type: 'button', 'aria-expanded': 'false' });
    drawerBtn.addEventListener('click', () => { onToggleDrawer?.(); });
    right.append(subChip, cancelBtn, cancelRevBtn, revertBtn, drawerBtn);
    syncSubAgent(subagentRun);
  } else if (isProj) {
    const phaseSel = mkSel(PHASES.map((p) => [p, p]), d.phase || node?.phase || 'DESIGN', 'Node lifecycle phase');
    const grpItems = [['', 'No Group'], ...(Array.isArray(groups) ? groups : []).map((g) => [g.id, g.name])];
    const groupSel = mkSel(grpItems, d.groupId ?? node?.groupId ?? '', 'Conversation group');
    const tempCb = mk('input', null, null, { type: 'checkbox', checked: Boolean(d.isTemporary ?? node?.isTemporary) });
    const tempLbl = mk('label', null, null, null, { display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '11.5px', color: 'var(--text-secondary)', cursor: 'pointer', whiteSpace: 'nowrap' });
    tempLbl.append(tempCb, mk('span', null, 'Temp'));

    const applyPatch = async (patch) => {
      try {
        if (ctx?.invokeIpc && node?.id) await ctx.invokeIpc('conversation:updateNode', { nodeId: node.id, ...patch });
        await onNodePatch?.(patch);
        ctx?.showToast?.('Node settings updated');
      } catch (err) {
        ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
      }
    };
    phaseSel.addEventListener('change', () => { void applyPatch({ phase: phaseSel.value }); });
    groupSel.addEventListener('change', () => { void applyPatch({ groupId: groupSel.value || null }); });
    tempCb.addEventListener('change', () => { void applyPatch({ isTemporary: tempCb.checked }); });

    const autoBtn = mk('button', 'btn btn-sm', '⚡ Automations', { type: 'button' });
    autoBtn.addEventListener('click', () => { ctx?.openAutomationsModal?.(node?.id); });

    drawerBtn = mk('button', 'btn btn-sm', '◧ Inspector', { type: 'button', 'aria-expanded': 'false' });
    drawerBtn.addEventListener('click', () => { onToggleDrawer?.(); });
    archBtn = mk('button', 'btn btn-sm btn-ghost', 'Archive', { type: 'button' });
    archBtn.addEventListener('click', () => { void onToggleArchive?.(); });
    const delBtn = mk('button', 'btn btn-sm btn-danger', 'Delete', { type: 'button' });
    delBtn.addEventListener('click', () => { void onDelete?.(); });

    right.append(phaseSel, groupSel, tempLbl, autoBtn, drawerBtn, archBtn, delBtn);
  } else {
    const promoteBtn = mk('button', 'btn btn-sm btn-primary', 'Promote to Project →', { type: 'button' });
    promoteBtn.addEventListener('click', () => {
      if (onPromote) onPromote();
      else openPromoteProjectModal(ctx, conv);
    });
    archBtn = mk('button', 'btn btn-sm btn-ghost', conv?.archivedAt ? 'Restore' : 'Archive', { type: 'button' });
    archBtn.addEventListener('click', () => { void onToggleArchive?.(); });
    const delBtn = mk('button', 'btn btn-sm btn-danger', 'Delete', { type: 'button' });
    delBtn.addEventListener('click', () => { void onDelete?.(); });
    right.append(promoteBtn, archBtn, delBtn);
  }

  header.append(left, right);
  return {
    el: header,
    syncStats(nextCost, nextTokens, extra) { statsChip.textContent = fmtStats(nextCost, nextTokens, extra); },
    syncModel(nextProv, nextModel) {
      modelChip.className = `badge ${PROV_BADGE[nextProv] || 'badge-local'} mono`;
      modelChip.textContent = `${nextProv || 'gemini'} / ${nextModel || 'default'}`;
    },
    syncArchived(archivedAt) { if (archBtn) archBtn.textContent = archivedAt ? 'Restore' : 'Archive'; },
    syncWorkingDir,
    syncSubAgent,
    setDrawerOpen(open) {
      if (!drawerBtn) return;
      drawerBtn.classList.toggle('btn-primary', Boolean(open));
      drawerBtn.setAttribute('aria-expanded', String(Boolean(open)));
    },
    setBrowserOpen(open) { browserBtn.classList.toggle('btn-primary', Boolean(open)); browserBtn.setAttribute('aria-expanded', String(Boolean(open))); },
  };
}
