/** @fileoverview Modals for creating conversations, linking cognitive handoffs, and managing conversation groups. */
import { addOpts, mk } from './dag-workbench-drawer.js';
import { getOtherUpstreamParents } from '../modals/handoff-mode-modal.js';
import { buildUnifiedModelPicker } from '../llm/model-picker-select.js';

const GROUP_COLORS = ['amber', 'emerald', 'violet', 'cyan', 'indigo'];
const COLOR_HEX = { amber: 'var(--mx-grp-3)', emerald: 'var(--mx-grp-2)', violet: 'var(--mx-grp-4)', cyan: 'var(--mx-grp-5)', indigo: 'var(--mx-grp-1)' };
let activeClose = null;

const field = (label, ctrl) => { const w = mk('div'); w.append(mk('label', 'field-label', label), ctrl); return w; };
const selOpts = (items, val) => { const s = addOpts(mk('select', 'select'), items); if (val !== undefined) s.value = val; return s; };
const primaryNodes = (graph) => (graph?.nodes || []).filter((n) => n.type !== 'MemoryADRNode' && n.type !== 'CommitProvenanceNode');
const mkSubmitRow = (submitLabel, cancelLabel, close) => {
  const submitBtn = mk('button', 'btn btn-primary', submitLabel, null, { type: 'submit' });
  const actions = mk('div', 'modal-actions');
  actions.append(mk('button', 'btn btn-ghost', cancelLabel, null, { type: 'button', onclick: close }), submitBtn);
  return { actions, submitBtn };
};
async function runAsync(ctx, btn, fn) {
  if (btn) btn.disabled = true;
  try { await fn(); } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); } finally { if (btn?.isConnected) btn.disabled = false; }
}

function mountModal(title, renderBody) {
  const root = document.getElementById('modal-root');
  if (!root) return;
  if (activeClose) activeClose();
  const bd = mk('div', 'modal-backdrop');
  const dlg = mk('div', 'modal-dialog', null, null, { role: 'dialog', tabIndex: -1 });
  dlg.setAttribute('aria-modal', 'true'); dlg.setAttribute('aria-labelledby', 'dag-graph-modal-title');
  const closeBtn = mk('button', 'modal-close', '×', null, { type: 'button' }); closeBtn.setAttribute('aria-label', 'Close');
  const [head, body] = [mk('div', 'modal-head'), mk('div', 'modal-body')];
  head.append(mk('h3', null, title, null, { id: 'dag-graph-modal-title' }), closeBtn);
  dlg.append(head, body); bd.appendChild(dlg);
  const onKey = (ev) => { if (ev.key === 'Escape') close(); };
  const close = () => { window.removeEventListener('keydown', onKey); if (activeClose === close) activeClose = null; bd.remove(); };
  activeClose = close;
  closeBtn.addEventListener('click', close);
  bd.addEventListener('click', (ev) => { if (ev.target === bd) close(); });
  window.addEventListener('keydown', onKey);
  root.replaceChildren(bd);
  renderBody(body, close);
  (body.querySelector('input, select, textarea') || dlg).focus();
}

/** Opens modal to create a persistent or temporary conversation node on the project graph. */
export function openCreateConversationModal(ctx, graph, onCreated, defaultTemp = false) {
  mountModal(defaultTemp ? 'New Temporary Conversation' : 'New Conversation Node', (body, close) => {
    const form = mk('form', 'view-stack');
    const nameIn = mk('input', 'input', null, null, { type: 'text', required: true, placeholder: 'e.g. Auth Middleware Design' });
    const allPhases = [...new Set(['DESIGN', 'PLAN', 'EXECUTE', 'REVIEW', ...(Array.isArray(graph?.customPhases) ? graph.customPhases : [])])];
    const phaseSel = selOpts(allPhases.map((p) => [p, p]), 'DESIGN');
    const customTagIn = mk('input', 'input', null, null, { type: 'text', placeholder: 'Or custom tag (e.g. SPIKE)', maxLength: 24 });
    const groupSel = selOpts([['', 'No Group'], ...(graph?.groups || []).map((g) => [g.id, g.name])], '');
    const parentSel = selOpts([['', 'None (Standalone)'], ...primaryNodes(graph).map((n) => [n.id, n.data?.label || n.id])], '');
    const modelPicker = buildUnifiedModelPicker(ctx);
    const tempRow = mk('label', 'toggle-row');
    const tempCb = mk('input', null, null, null, { type: 'checkbox', checked: Boolean(defaultTemp) });
    tempRow.append(mk('span', null, 'Temporary Conversation (Do not save to .ag-memory-mcp)'), tempCb);
    const grid1 = mk('div', 'form-grid');
    grid1.append(field('Tag / Phase', phaseSel), field('Conversation Group', groupSel));
    const { actions, submitBtn } = mkSubmitRow('Create Conversation', 'Cancel', close);
    form.append(field('Conversation Name', nameIn), grid1, field('Custom Tag (optional)', customTagIn), field('Link From Upstream Conversation', parentSel), modelPicker.el, tempRow, actions);
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const title = nameIn.value.trim();
      if (!title) return;
      const chosenPhase = customTagIn.value.trim().toUpperCase().slice(0, 24) || phaseSel.value;
      const { provider, modelId, apiKeyId } = modelPicker.getSelection();
      void runAsync(ctx, submitBtn, async () => {
        const res = await ctx.invokeIpc('conversation:createNode', {
          title, phase: chosenPhase, groupId: groupSel.value || null,
          parentNodeId: parentSel.value || null, provider, modelId, apiKeyId: apiKeyId ?? null, isTemporary: tempCb.checked,
        });
        close(); ctx?.showToast?.(`Created ${tempCb.checked ? 'temporary ' : ''}conversation "${title}"`);
        if (onCreated) await onCreated(res?.node?.id, res?.handoffMarkdown);
      });
    });
    body.appendChild(form);
  });
}

/** Opens modal to link upstream/downstream conversations with handoff context and unlink active edges. */
export function openLinkConversationsModal(ctx, graph, onMutated) {
  mountModal('Link Conversations & Context Handoff', (body, close) => {
    const nodes = primaryNodes(graph);
    const opts = nodes.map((n) => [n.id, n.data?.label || n.id]);
    const labelOf = (id) => nodes.find((n) => n.id === id)?.data?.label || id;
    const form = mk('form', 'view-stack');
    const srcSel = selOpts(opts, opts[0]?.[0]);
    const dstSel = selOpts(opts, opts[1]?.[0] || opts[0]?.[0]);
    const reasonIn = mk('input', 'input', null, null, { type: 'text', placeholder: 'e.g. Inherit finalized schema & architecture ADR' });
    const modeSel = selOpts([['merge', 'Merge contexts (keep existing + add new)'], ['overwrite', 'Overwrite & unlink previous parent(s)']], 'merge');
    const modeField = field('Handoff Context Mode (Existing Upstream Detected)', modeSel);
    const tempWarn = mk('div', 'badge badge-danger', 'Temporary source cannot link into a persistent node — promote source or mark target Temporary.', { display: 'none', whiteSpace: 'normal', padding: '6px 9px', borderRadius: '6px' });
    const syncLinkState = () => {
      const other = getOtherUpstreamParents(dstSel.value, srcSel.value, nodes, graph?.edges);
      modeField.style.display = other.length > 0 ? '' : 'none';
      const srcN = nodes.find((n) => n.id === srcSel.value), dstN = nodes.find((n) => n.id === dstSel.value);
      const badTemp = Boolean(srcN?.data?.isTemporary && dstN && !dstN.data?.isTemporary);
      tempWarn.style.display = badTemp ? '' : 'none';
    };
    srcSel.addEventListener('change', syncLinkState); dstSel.addEventListener('change', syncLinkState); syncLinkState();
    const { actions, submitBtn } = mkSubmitRow('Link Conversations', 'Cancel', close);
    form.append(field('Upstream Conversation (Context Source)', srcSel), field('Downstream Conversation (Inherits Context)', dstSel), modeField, tempWarn, field('Handoff Note / Reason', reasonIn), actions);
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      if (!srcSel.value || !dstSel.value || srcSel.value === dstSel.value) { ctx?.showToast?.('Select two distinct conversations to link', 'error'); return; }
      void runAsync(ctx, submitBtn, async () => {
        const handoffMode = modeField.style.display === 'none' ? 'merge' : modeSel.value;
        const res = await ctx.invokeIpc('conversation:linkNodes', { sourceNodeId: srcSel.value, targetNodeId: dstSel.value, reason: reasonIn.value.trim() || undefined, handoffMode });
        close(); ctx?.showToast?.(handoffMode === 'overwrite' ? 'Linked conversation (overwrote prior context)' : 'Linked conversations with cognitive handoff');
        if (onMutated) await onMutated(dstSel.value, res?.handoffMarkdown);
      });
    });
    let edges = [...(graph?.edges || [])];
    const edgeList = mk('div', 'view-stack', null, { maxHeight: '180px', overflowY: 'auto' });
    const renderEdgesList = () => {
      edgeList.replaceChildren();
      if (!edges.length) { edgeList.appendChild(mk('div', 'muted', 'No active conversation edges.')); return; }
      for (const e of edges) {
        const row = mk('div', 'card', null, { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', padding: '7px 10px', background: 'var(--mx-panel)', borderColor: 'var(--mx-line-subtle)' });
        const info = mk('div', null, null, { display: 'flex', alignItems: 'center', gap: '6px', minWidth: '0' });
        info.append(mk('span', 'mono', `${labelOf(e.source)} → ${labelOf(e.target)}`, { fontSize: '11px', color: 'var(--mx-ink-1)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }), mk('span', 'badge badge-gold', e.edgeKind || 'LINK', { fontSize: '10px' }));
        const unlinkBtn = mk('button', 'btn btn-sm btn-danger', 'Unlink', null, { type: 'button' });
        unlinkBtn.onclick = () => void runAsync(ctx, unlinkBtn, async () => {
          await ctx.invokeIpc('conversation:unlinkNodes', { sourceNodeId: e.source, targetNodeId: e.target });
          edges = edges.filter((x) => !(x.source === e.source && x.target === e.target && x.edgeKind === e.edgeKind));
          renderEdgesList(); ctx?.showToast?.('Unlinked conversation edge');
          if (onMutated) await onMutated();
        });
        row.append(info, unlinkBtn); edgeList.appendChild(row);
      }
    };
    renderEdgesList();
    body.append(form, field('Active Conversation Edges', edgeList));
  });
}

/** Opens modal to view, create, and delete conversation groups. */
export function openGroupManagerModal(ctx, graph, onMutated) {
  mountModal('Conversation Groups', (body, close) => {
    let groups = [...(graph?.groups || [])];
    const listEl = mk('div', 'view-stack', null, { maxHeight: '200px', overflowY: 'auto' });
    const renderGroups = () => {
      listEl.replaceChildren();
      if (!groups.length) { listEl.appendChild(mk('div', 'muted', 'No groups created yet.')); return; }
      for (const g of groups) {
        const col = COLOR_HEX[g.color] || 'var(--mx-grp-3)';
        const row = mk('div', 'card', null, { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', padding: '7px 10px', background: 'var(--mx-panel)', borderColor: 'var(--mx-line-subtle)' });
        const left = mk('div', null, null, { display: 'flex', alignItems: 'center', gap: '8px' });
        left.append(mk('span', 'badge', g.color || 'amber', { borderColor: col, color: col, background: 'var(--mx-panel)' }), mk('strong', null, g.name, { color: 'var(--mx-ink-1)' }));
        const delBtn = mk('button', 'btn btn-sm btn-danger', 'Delete', null, { type: 'button' });
        delBtn.onclick = () => void runAsync(ctx, delBtn, async () => {
          await ctx.invokeIpc('conversation:deleteGroup', { groupId: g.id });
          groups = groups.filter((x) => x.id !== g.id);
          renderGroups(); ctx?.showToast?.(`Deleted group "${g.name}"`);
          if (onMutated) await onMutated();
        });
        row.append(left, delBtn); listEl.appendChild(row);
      }
    };
    renderGroups();
    const form = mk('form', 'view-stack');
    const nameIn = mk('input', 'input', null, null, { type: 'text', required: true, placeholder: 'e.g. Architecture & API' });
    const colorSel = selOpts(GROUP_COLORS.map((c) => [c, c]), 'amber');
    const grid = mk('div', 'form-grid');
    grid.append(field('Group Name', nameIn), field('Color', colorSel));
    const { actions, submitBtn } = mkSubmitRow('Create Group', 'Close', close);
    form.append(grid, actions);
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const name = nameIn.value.trim();
      if (!name) return;
      void runAsync(ctx, submitBtn, async () => {
        const saved = await ctx.invokeIpc('conversation:upsertGroup', { name, color: colorSel.value });
        groups = groups.some((x) => x.id === saved.id) ? groups.map((x) => (x.id === saved.id ? saved : x)) : [...groups, saved];
        nameIn.value = ''; renderGroups(); ctx?.showToast?.(`Created group "${saved.name || name}"`);
        if (onMutated) await onMutated();
      });
    });
    body.append(field('Existing Groups', listEl), form);
  });
}
