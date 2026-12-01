/** @fileoverview Reusable Warm Obsidian Glass confirmation modal and domain archive/delete helpers. */
import { mountModal } from './workspace-modals.js';

const el = (tag, cls, text, props, css) => {
  const n = Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text != null ? { textContent: String(text) } : {}, props || {});
  if (css) Object.assign(n.style, css);
  return n;
};

/** Opens a confirmation dialog with an optional boolean checkbox (e.g., cascade or delete worktrees). */
export function openConfirmModal(cfg) {
  mountModal(cfg.title || 'Confirm Action', false, (body, close) => {
    const form = el('form', 'view-stack', null, null, { minHeight: '0' });
    form.append(el('p', 'secondary', cfg.message || 'Are you sure you want to proceed?', null, { margin: '0', lineHeight: '1.5', fontSize: '12.5px' }));
    let cb = null;
    if (cfg.checkboxLabel) {
      const row = el('label', 'toggle-row', null, null, { cursor: 'pointer' });
      cb = el('input', null, null, { type: 'checkbox', checked: Boolean(cfg.checkboxDefault) });
      row.append(el('span', null, cfg.checkboxLabel), cb);
      form.append(row);
    }
    const actions = el('div', 'modal-actions');
    const cancelBtn = el('button', 'btn btn-ghost', 'Cancel', { type: 'button' });
    const okBtn = el('button', `btn ${cfg.danger ? 'btn-danger' : 'btn-primary'}`, cfg.confirmLabel || 'Confirm', { type: 'submit' });
    cancelBtn.addEventListener('click', close);
    actions.append(cancelBtn, okBtn);
    form.append(actions);
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      okBtn.disabled = true;
      try { await cfg.onConfirm?.({ checked: Boolean(cb?.checked) }); close(); }
      catch (err) { okBtn.disabled = false; body.append(el('div', 'badge badge-danger', err instanceof Error ? err.message : String(err))); }
    });
    body.append(form);
  });
}

/** Prompts to archive a DAG conversation node with optional descendant cascade. */
export function promptArchiveNode(ctx, node, onDone) {
  const label = node?.data?.label || node?.title || node?.id;
  openConfirmModal({
    title: 'Archive Conversation Node', message: `Archive "${label}"? You can restore it anytime from Settings → Data & Archive.`,
    confirmLabel: 'Archive', checkboxLabel: 'Also archive descendant child branches',
    onConfirm: async ({ checked }) => {
      await ctx.invokeIpc('conversation:setArchived', { nodeId: node.id, archived: true, cascade: checked });
      ctx?.showToast?.(`Archived "${label}"`); await onDone?.();
    },
  });
}

/** Prompts to permanently delete a DAG conversation node (reparenting children unless cascade is checked). */
export function promptDeleteNode(ctx, node, onDone) {
  const label = node?.data?.label || node?.title || node?.id;
  openConfirmModal({
    title: 'Delete Conversation Node', message: `Permanently delete "${label}"? Direct child branches will be reparented unless cascade is checked.`,
    confirmLabel: 'Delete Permanently', danger: true, checkboxLabel: 'Cascade delete descendant child branches',
    onConfirm: async ({ checked }) => {
      await ctx.invokeIpc('conversation:deleteNode', { nodeId: node.id, cascade: checked });
      ctx?.showToast?.(`Deleted "${label}"`); await onDone?.();
    },
  });
}

/** Prompts to permanently delete an Impromptu conversation and its transcript. */
export function promptDeleteImpromptu(ctx, conv, onDone) {
  const label = conv?.title || conv?.id;
  openConfirmModal({
    title: 'Delete Impromptu Chat', message: `Permanently delete "${label}" and all its transcript turns?`,
    confirmLabel: 'Delete Permanently', danger: true,
    onConfirm: async () => {
      await ctx.invokeIpc('impromptu:delete', { conversationId: conv.id });
      await ctx?.refreshQuickChats?.(); ctx?.showToast?.(`Deleted "${label}"`); await onDone?.();
    },
  });
}

/** Prompts to archive or permanently delete a sidebar Quick Chat. */
export function promptArchiveOrDeleteItem(ctx, kind, item, onDone) {
  const label = item.title || item.id;
  openConfirmModal({
    title: kind === 'node' ? 'Archive or Delete Conversation' : 'Archive or Delete Quick Chat',
    message: `Archive "${label}" (recoverable in Settings → Data & Archive), or check below to permanently delete it.`,
    confirmLabel: 'Confirm', danger: true, checkboxLabel: 'Permanently delete instead of archiving',
    onConfirm: async ({ checked }) => {
      if (kind === 'node') await ctx.invokeIpc(checked ? 'conversation:deleteNode' : 'conversation:setArchived', checked ? { nodeId: item.id, cascade: false } : { nodeId: item.id, archived: true, cascade: false });
      else await ctx.invokeIpc(checked ? 'impromptu:delete' : 'impromptu:setArchived', checked ? { conversationId: item.id } : { conversationId: item.id, archived: true });
      ctx?.showToast?.(`${checked ? 'Deleted' : 'Archived'} "${label}"`);
      await onDone?.();
    },
  });
}
