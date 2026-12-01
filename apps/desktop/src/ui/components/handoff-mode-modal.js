/** @fileoverview Merge vs. Overwrite handoff confirmation modal and canvas link helper. */

const mk = (tag, cls, text, props, css) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (props) for (const [k, v] of Object.entries(props)) { if (k.startsWith('aria-')) n.setAttribute(k, String(v)); else n[k] = v; }
  if (css) Object.assign(n.style, css);
  return n;
};

/** Returns existing upstream parent node IDs for `targetId` excluding `excludeSourceId`. */
export function getOtherUpstreamParents(targetId, excludeSourceId, nodes, edges) {
  const ids = new Set();
  for (const e of edges || []) {
    if (e.target === targetId && e.source && e.source !== excludeSourceId) ids.add(e.source);
  }
  const target = (nodes || []).find((n) => n.id === targetId);
  if (target?.data?.parentNodeId && target.data.parentNodeId !== excludeSourceId) ids.add(target.data.parentNodeId);
  return [...ids];
}

/** Prompts the user to Merge or Overwrite when `target` already has upstream handoff context. */
export function promptHandoffModeModal({ sourceLabel, targetLabel, existingLabels }) {
  return new Promise((resolve) => {
    const root = document.getElementById('modal-root');
    if (!root) { resolve('merge'); return; }
    const bd = mk('div', 'modal-backdrop');
    const dlg = mk('div', 'modal-dialog', null, { role: 'dialog', tabIndex: -1 });
    dlg.setAttribute('aria-modal', 'true');
    const head = mk('div', 'modal-head');
    const closeBtn = mk('button', 'modal-close', '×', { type: 'button', 'aria-label': 'Close' });
    head.append(mk('h3', null, 'Existing Upstream Context Detected'), closeBtn);

    const body = mk('div', 'modal-body');
    const desc = mk('p', null, `"${targetLabel}" already inherits cognitive handoff from ${existingLabels.map((l) => `"${l}"`).join(', ')}. How should "${sourceLabel}" be linked?`, null, { margin: '0', fontSize: '12.5px', lineHeight: '1.5' });
    const actions = mk('div', 'modal-actions', null, null, { flexWrap: 'wrap' });
    const cancelBtn = mk('button', 'btn btn-ghost', 'Cancel', { type: 'button' });
    const overBtn = mk('button', 'btn btn-danger', 'Overwrite & Unlink Prior', { type: 'button' });
    const mergeBtn = mk('button', 'btn btn-primary', 'Merge Contexts', { type: 'button' });

    const done = (val) => { window.removeEventListener('keydown', onKey); bd.remove(); resolve(val); };
    const onKey = (ev) => { if (ev.key === 'Escape') done(null); };
    closeBtn.addEventListener('click', () => done(null));
    cancelBtn.addEventListener('click', () => done(null));
    overBtn.addEventListener('click', () => done('overwrite'));
    mergeBtn.addEventListener('click', () => done('merge'));
    bd.addEventListener('click', (ev) => { if (ev.target === bd) done(null); });
    window.addEventListener('keydown', onKey);

    actions.append(cancelBtn, overBtn, mergeBtn);
    body.append(desc, actions);
    dlg.append(head, body);
    bd.append(dlg);
    root.replaceChildren(bd);
    mergeBtn.focus();
  });
}

/** Links two DAG nodes, enforcing Temporary-node guardrails and prompting Merge vs Overwrite if needed. */
export async function linkNodesWithConfirmation(ctx, { sourceNodeId, targetNodeId, nodes, edges, reason }) {
  const src = (nodes || []).find((n) => n.id === sourceNodeId);
  const dst = (nodes || []).find((n) => n.id === targetNodeId);
  if (src?.data?.isTemporary && !dst?.data?.isTemporary) {
    throw new Error(`Temporary conversation "${src.data?.label || sourceNodeId}" cannot link into a persistent conversation. Promote it first or mark "${dst?.data?.label || targetNodeId}" as Temporary.`);
  }
  const existingIds = getOtherUpstreamParents(targetNodeId, sourceNodeId, nodes, edges);
  let handoffMode = 'merge';
  if (existingIds.length > 0) {
    const labelOf = (id) => (nodes || []).find((n) => n.id === id)?.data?.label || id;
    const choice = await promptHandoffModeModal({
      sourceLabel: labelOf(sourceNodeId), targetLabel: labelOf(targetNodeId), existingLabels: existingIds.map(labelOf),
    });
    if (!choice) return null;
    handoffMode = choice;
  }
  return ctx.invokeIpc('conversation:linkNodes', { sourceNodeId, targetNodeId, ...(reason ? { reason } : {}), handoffMode });
}
