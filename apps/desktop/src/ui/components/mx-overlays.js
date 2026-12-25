/** @fileoverview Matrix v3 overlay primitives: confirm dialogs, right drawers, popovers, and toasts. */
import { h } from './dom.js';
import { icon } from './icon.js';

/** Opens a confirmation dialog (`Escape` or backdrop closes and restores focus). */
export function openMxConfirmDialog({ title = 'Confirm', message = '', confirmLabel = 'Confirm', cancelLabel = 'Cancel', destructive = false, onConfirm } = {}) {
  const modalRoot = document.getElementById('modal-root');
  if (!modalRoot) return () => {};
  const opener = typeof HTMLElement !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null;

  const close = () => {
    modalRoot.replaceChildren();
    window.removeEventListener('keydown', onKey);
    opener?.focus?.();
  };
  const onKey = (ev) => { if (ev.key === 'Escape') { ev.preventDefault(); close(); } };

  const confirmBtn = h('button', {
    className: `mx-btn ${destructive ? 'mx-btn--danger' : 'mx-btn--primary'}`,
    type: 'button',
    onClick: async () => { confirmBtn.disabled = true; try { await onConfirm?.(); } finally { close(); } },
  }, confirmLabel);
  const cancelBtn = h('button', { className: 'mx-btn', type: 'button', onClick: close }, cancelLabel);

  const backdrop = h('div', { className: 'mx-scrim-backdrop', onClick: (ev) => { if (ev.target === backdrop) close(); } },
    h('div', { className: 'mx-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
      h('div', { className: 'mx-dialog-head' },
        h('h2', { className: 'mx-sec-title' }, title),
        h('button', { className: 'mx-icon-btn', type: 'button', 'aria-label': 'Close', onClick: close }, icon('close', { size: 16 })),
      ),
      message ? h('p', { className: 'mx-small' }, message) : null,
      h('div', { className: 'mx-dialog-foot' }, cancelBtn, confirmBtn),
    ),
  );

  window.addEventListener('keydown', onKey);
  modalRoot.replaceChildren(backdrop);
  cancelBtn.focus();
  return close;
}

/** Opens a right-hand slide-over drawer for forms, file viewers, and worktree inspection. */
export function openMxDrawer({ title = '', subtitle = '', wide = false, backdropClass = '', dialogClass = '', renderBody, renderFooter, onClose } = {}) {
  const modalRoot = document.getElementById('modal-root');
  if (!modalRoot) return () => {};
  const opener = typeof HTMLElement !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null;

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    modalRoot.replaceChildren();
    window.removeEventListener('keydown', onKey);
    onClose?.();
    opener?.focus?.();
  };
  const onKey = (ev) => { if (ev.key === 'Escape') { ev.preventDefault(); close(); } };

  const closeBtn = h('button', { className: 'mx-icon-btn', type: 'button', 'aria-label': 'Close drawer', onClick: close }, icon('close', { size: 16 }));
  const bodyEl = h('div', { className: 'mx-drawer-body' });
  const footEl = renderFooter ? h('div', { className: 'mx-drawer-foot' }) : null;

  renderBody?.(bodyEl, close);
  if (footEl) renderFooter(footEl, close);

  const backdrop = h('div', { className: `mx-scrim-backdrop mx-scrim-backdrop--drawer${backdropClass ? ` ${backdropClass}` : ''}`, onClick: (ev) => { if (ev.target === backdrop) close(); } },
    h('aside', { className: `mx-drawer${wide ? ' mx-drawer--wide' : ''}${dialogClass ? ` ${dialogClass}` : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': title || 'Drawer' },
      h('div', { className: 'mx-drawer-head' },
        h('div', null, h('h2', { className: 'mx-sec-title' }, title), subtitle ? h('div', { className: 'mx-small' }, subtitle) : null),
        closeBtn,
      ),
      bodyEl,
      footEl,
    ),
  );

  window.addEventListener('keydown', onKey);
  modalRoot.replaceChildren(backdrop);
  closeBtn.focus();
  return close;
}

/** Anchors a floating popover or menu relative to `anchorEl`, returning a `close` handle. */
export function openMxPopover(anchorEl, contentEl, { align = 'end', onClose } = {}) {
  const existing = document.body.querySelector('.mx-popover-host');
  existing?.remove();

  const host = h('div', { className: 'mx-popover-host' }, contentEl);
  document.body.append(host);

  const rect = anchorEl.getBoundingClientRect();
  const top = Math.min(window.innerHeight - 16, Math.round(rect.bottom + 4));
  contentEl.style.setProperty('top', `${top}px`);
  if (align === 'start') contentEl.style.setProperty('left', `${Math.max(8, Math.round(rect.left))}px`);
  else contentEl.style.setProperty('right', `${Math.max(8, Math.round(window.innerWidth - rect.right))}px`);

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    host.remove();
    window.removeEventListener('pointerdown', onDown, true);
    window.removeEventListener('keydown', onKey);
    onClose?.();
  };
  const onDown = (ev) => { if (!contentEl.contains(ev.target) && !anchorEl.contains(ev.target)) close(); };
  const onKey = (ev) => { if (ev.key === 'Escape') { ev.preventDefault(); close(); anchorEl.focus?.(); } };

  setTimeout(() => { window.addEventListener('pointerdown', onDown, true); window.addEventListener('keydown', onKey); }, 0);
  return close;
}

/** Shows a toast above the status bar (4s auto-dismiss for info; persistent for errors). */
export function showMxToast(message, { kind = 'info', actionLabel = '', onAction, entityId = '' } = {}) {
  const root = document.getElementById('toast-root');
  if (!root) return;
  root.className = 'mx-toast-stack';
  root.setAttribute?.('aria-live', 'polite');
  root.setAttribute?.('aria-atomic', 'false');
  const toast = h('div', { className: 'mx-toast', role: kind === 'error' ? 'alert' : 'status', dataset: { kind, ...(entityId ? { entityId } : {}) } },
    kind === 'error' ? icon('failed', { size: 16 }) : null,
    h('span', null, String(message)),
    actionLabel ? h('button', { className: 'mx-btn mx-btn--sm', type: 'button', onClick: () => { toast.remove(); onAction?.(); } }, actionLabel) : null,
    kind === 'error'
      ? h('button', { className: 'mx-icon-btn', type: 'button', 'aria-label': 'Dismiss error', onClick: () => toast.remove() }, icon('close', { size: 16 }))
      : null,
  );
  root.append(toast);
  if (kind !== 'error') setTimeout(() => toast.remove(), 4000);
}
