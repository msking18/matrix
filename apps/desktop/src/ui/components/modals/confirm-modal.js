/** @fileoverview Reusable confirmation dialog and domain archive/delete helpers. */
import { h } from '../core/dom.js';
import { mxButton, mxSwitch } from '../core/mx-primitives.js';
import { mountModal } from './workspace-modals.js';

/** Opens a confirmation dialog with an optional boolean toggle (e.g., cascade or delete worktrees). */
export function openConfirmModal(cfg) {
  mountModal(cfg.title || 'Confirm Action', false, (body, close) => {
    let checked = Boolean(cfg.checkboxDefault);
    const errEl = h('span', { className: 'mx-tag', dataset: { tone: 'danger' }, hidden: true });
    const okBtn = h('button', {
      className: `mx-btn ${cfg.danger ? 'mx-btn--danger' : 'mx-btn--primary'}`,
      type: 'submit',
      textContent: cfg.confirmLabel || 'Confirm',
    });

    const form = h('form', {
      className: 'mx-drawer-form',
      onSubmit: async (ev) => {
        ev.preventDefault();
        okBtn.disabled = true;
        errEl.hidden = true;
        try {
          await cfg.onConfirm?.({ checked });
          close();
        } catch (err) {
          okBtn.disabled = false;
          errEl.textContent = err instanceof Error ? err.message : String(err);
          errEl.hidden = false;
        }
      },
    },
      h('p', { className: 'mx-small' }, cfg.message || 'Are you sure you want to proceed?'),
      cfg.checkboxLabel ? mxSwitch({ label: cfg.checkboxLabel, checked, onChange: (v) => { checked = v; } }) : null,
      errEl,
      h('div', { className: 'mx-dialog-foot' }, mxButton({ label: 'Cancel', variant: 'ghost', onClick: close }), okBtn),
    );
    body.append(form);
  });
}

/** Prompts to archive a DAG conversation node with optional descendant cascade. */
export function promptArchiveNode(ctx, node, onDone) {
  const label = node?.data?.label || node?.title || node?.id;
  openConfirmModal({
    title: 'Archive Conversation Node',
    message: `Archive "${label}"? You can restore it anytime from Settings → Data & Archive.`,
    confirmLabel: 'Archive',
    checkboxLabel: 'Also archive descendant child branches',
    onConfirm: async ({ checked }) => {
      await ctx.invokeIpc('conversation:setArchived', { nodeId: node.id, archived: true, cascade: checked });
      ctx?.showToast?.(`Archived "${label}"`);
      await onDone?.();
    },
  });
}

/** Prompts to permanently delete a DAG conversation node (reparenting children unless cascade is checked). */
export function promptDeleteNode(ctx, node, onDone) {
  const label = node?.data?.label || node?.title || node?.id;
  openConfirmModal({
    title: 'Delete Conversation Node',
    message: `Permanently delete "${label}"? Direct child branches will be reparented unless cascade is checked.`,
    confirmLabel: 'Delete Permanently',
    danger: true,
    checkboxLabel: 'Cascade delete descendant child branches',
    onConfirm: async ({ checked }) => {
      await ctx.invokeIpc('conversation:deleteNode', { nodeId: node.id, cascade: checked });
      ctx?.showToast?.(`Deleted "${label}"`);
      await onDone?.();
    },
  });
}

/** Prompts to permanently delete an Quick Chat conversation and its transcript. */
export function promptDeleteQuickChat(ctx, conv, onDone) {
  const label = conv?.title || conv?.id;
  openConfirmModal({
    title: 'Delete Quick Chat',
    message: `Permanently delete "${label}" and all its transcript turns?`,
    confirmLabel: 'Delete Permanently',
    danger: true,
    onConfirm: async () => {
      await ctx.invokeIpc('quickChat:delete', { conversationId: conv.id });
      await ctx?.refreshQuickChats?.();
      ctx?.showToast?.(`Deleted "${label}"`);
      await onDone?.();
    },
  });
}

/** Prompts to archive or permanently delete a sidebar Quick Chat. */
export function promptArchiveOrDeleteItem(ctx, kind, item, onDone) {
  const label = item.title || item.id;
  openConfirmModal({
    title: kind === 'node' ? 'Archive or Delete Conversation' : 'Archive or Delete Quick Chat',
    message: `Archive "${label}" (recoverable in Settings → Data & Archive), or toggle below to permanently delete it.`,
    confirmLabel: 'Confirm',
    danger: true,
    checkboxLabel: 'Permanently delete instead of archiving',
    onConfirm: async ({ checked }) => {
      if (kind === 'node') await ctx.invokeIpc(checked ? 'conversation:deleteNode' : 'conversation:setArchived', checked ? { nodeId: item.id, cascade: false } : { nodeId: item.id, archived: true, cascade: false });
      else await ctx.invokeIpc(checked ? 'quickChat:delete' : 'quickChat:setArchived', checked ? { conversationId: item.id } : { conversationId: item.id, archived: true });
      ctx?.showToast?.(`${checked ? 'Deleted' : 'Archived'} "${label}"`);
      await onDone?.();
    },
  });
}
