/** @fileoverview Right-click context menu for multi-selected Model Discovery rows. */

const mk = (tag, cls, text, props) => Object.assign(
  document.createElement(tag),
  cls ? { className: cls } : {},
  text != null ? { textContent: String(text) } : {},
  props || {},
);

/**
 * Creates a dismissible right-click context menu controller for Vault model rows.
 * Supports bulk Enable/Show, Disable/Hide, Select All Filtered, Clear Selection, and immediate Apply.
 */
export function createModelContextMenu() {
  let menuEl = null;
  let cleanupFns = [];

  const close = () => {
    for (const fn of cleanupFns) fn();
    cleanupFns = [];
    if (menuEl) {
      menuEl.remove?.();
      menuEl = null;
    }
  };

  const open = ({ x = 0, y = 0, selectedCount = 0, dirtyCount = 0, host = document.body, actions = {} }) => {
    close();
    const menu = mk('div', 'ctx-menu', null, { role: 'menu' });
    menu.append(mk('div', 'ctx-menu-head mono', `${selectedCount} model${selectedCount === 1 ? '' : 's'} selected`));

    const addItem = (label, onClick, disabled = false, cls = '') => {
      const btn = mk('button', `ctx-menu-item ${cls}`.trim(), label, { type: 'button', role: 'menuitem', disabled });
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation?.();
        close();
        onClick?.();
      });
      menu.append(btn);
    };

    addItem(`Enable / Unhide (${selectedCount})`, actions.onEnable, selectedCount === 0);
    addItem(`Disable / Hide (${selectedCount})`, actions.onDisable, selectedCount === 0);
    menu.append(mk('div', 'ctx-menu-sep'));
    addItem('Select All Filtered (Shift+A)', actions.onSelectAll);
    addItem('Clear Selection', actions.onClear, selectedCount === 0);
    if (dirtyCount > 0 && actions.onApply) {
      menu.append(mk('div', 'ctx-menu-sep'));
      addItem(`Apply Changes (${dirtyCount})`, actions.onApply, false, 'is-accent');
    }

    const winW = typeof window !== 'undefined' ? (window.innerWidth || 1024) : 1024;
    const winH = typeof window !== 'undefined' ? (window.innerHeight || 768) : 768;
    const left = Math.max(8, Math.min(Number(x) || 0, winW - 230));
    const top = Math.max(8, Math.min(Number(y) || 0, winH - 220));
    Object.assign(menu.style, { left: `${left}px`, top: `${top}px` });

    (host || document.body)?.append?.(menu);
    menuEl = menu;

    const onDocClick = (ev) => { if (menuEl && !menuEl.contains?.(ev.target)) close(); };
    const onKey = (ev) => { if (ev.key === 'Escape') close(); };
    const win = typeof window !== 'undefined' ? window : null;
    document.addEventListener?.('click', onDocClick);
    document.addEventListener?.('keydown', onKey);
    win?.addEventListener?.('resize', close);
    cleanupFns = [
      () => document.removeEventListener?.('click', onDocClick),
      () => document.removeEventListener?.('keydown', onKey),
      () => win?.removeEventListener?.('resize', close),
    ];
    return menu;
  };

  return { open, close, isOpen: () => Boolean(menuEl) };
}
