/** @fileoverview Global workspace modals, drawers, and form helpers. */
import { h } from '../core/dom.js';
import { icon } from '../core/icon.js';

let activeClose = null;

export const field = (label, ctrl) => h('div', { className: 'mx-field' }, h('label', { className: 'mx-field-label' }, label), ctrl);
export const mkIn = (type, cls, props) => h('input', { className: cls ? `mx-input ${cls}` : 'mx-input', type, ...(props || {}) });

export const modalActions = (label, close) => {
  const submitBtn = h('button', { className: 'mx-btn mx-btn--primary', type: 'submit', textContent: label });
  const cancelBtn = h('button', { className: 'mx-btn mx-btn--ghost', type: 'button', textContent: 'Cancel', onClick: close });
  return { actions: h('div', { className: 'mx-dialog-foot' }, cancelBtn, submitBtn), submitBtn };
};

export const runSubmit = async (ctx, btn, fn) => {
  btn.disabled = true;
  try {
    await fn();
  } catch (err) {
    ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
    btn.disabled = false;
  }
};

/** Mounts a dialog or right-hand drawer into `#modal-root` using Matrix v3 overlay surfaces. */
export function mountModal(title, isDrawer, renderBody) {
  const root = document.getElementById('modal-root');
  if (!root) return;
  if (activeClose) activeClose();

  const closeBtn = h('button', { className: 'mx-icon-btn', type: 'button', 'aria-label': 'Close' }, icon('close', { size: 16 }));
  const body = h('div', { className: isDrawer ? 'mx-drawer-body' : 'mx-dialog-body' });
  const head = h('div', { className: isDrawer ? 'mx-drawer-head' : 'mx-dialog-head' },
    h('h3', { id: 'matrix-modal-title', className: 'mx-sec-title' }, title),
    closeBtn,
  );
  const dlg = h(isDrawer ? 'aside' : 'div', {
    className: isDrawer ? 'mx-drawer' : 'mx-dialog',
    role: 'dialog',
    tabIndex: -1,
    'aria-modal': 'true',
    'aria-labelledby': 'matrix-modal-title',
  }, head, body);

  const bd = h('div', {
    className: `mx-scrim-backdrop${isDrawer ? ' mx-scrim-backdrop--drawer' : ''}`,
    onClick: (ev) => { if (ev.target === bd) close(); },
  }, dlg);

  const opener = typeof HTMLElement !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const onKey = (ev) => {
    if (ev.key === 'Escape') { close(); return; }
    if (ev.key !== 'Tab' || typeof dlg.querySelectorAll !== 'function') return;
    const focusables = [...dlg.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')];
    if (!focusables.length) return;
    const first = focusables[0], last = focusables[focusables.length - 1];
    if (ev.shiftKey && document.activeElement === first) { ev.preventDefault(); last.focus?.(); }
    else if (!ev.shiftKey && document.activeElement === last) { ev.preventDefault(); first.focus?.(); }
  };
  const close = () => {
    window.removeEventListener('keydown', onKey);
    if (activeClose === close) activeClose = null;
    bd.remove();
    opener?.focus?.();
  };
  activeClose = close;
  closeBtn.addEventListener('click', close);
  window.addEventListener('keydown', onKey);

  root.replaceChildren(bd);
  renderBody(body, close);
  (body.querySelector('input, select, textarea') || dlg).focus();
}

export { openWorkspaceSwitcherModal } from './workspace-switcher-modal.js';
export { openAddProjectModal } from './add-project-modal.js';
export { openPromoteProjectModal } from './promote-project-modal.js';

/** Opens the Full-View Settings screen (`Ctrl+,`). */
export async function openSettingsDrawer(ctx) {
  if (typeof ctx?.switchView === 'function') {
    await ctx.switchView('settings');
  }
}
