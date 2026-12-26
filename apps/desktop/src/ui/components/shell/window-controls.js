/** @fileoverview Frameless Electron desktop window controls and titlebar double-click handler. */
import { icon } from '../core/icon.js';

export function mountWindowControls() {
  const api = typeof window !== 'undefined' ? window.matrixDesktop : null;
  const controlsEl = document.getElementById('win-controls');
  if (!api?.isElectron || !controlsEl) return () => {};

  const minBtn = document.getElementById('win-min-btn');
  const maxBtn = document.getElementById('win-max-btn');
  const closeBtn = document.getElementById('win-close-btn');
  const chromeEl = document.querySelector('.mx-titlebar') || document.querySelector('.os-chrome');

  controlsEl.hidden = false;

  const syncMaxState = (isMax) => {
    if (!maxBtn) return;
    maxBtn.replaceChildren(icon(isMax ? 'win-restore' : 'win-max', { size: 16 }));
    maxBtn.title = isMax ? 'Restore' : 'Maximize';
    maxBtn.setAttribute('aria-label', maxBtn.title);
  };

  minBtn?.addEventListener('click', () => { void api.minimizeWindow?.(); });
  maxBtn?.addEventListener('click', () => {
    void api.toggleMaximizeWindow?.().then((val) => syncMaxState(Boolean(val)));
  });
  closeBtn?.addEventListener('click', () => { void api.closeWindow?.(); });

  const onChromeDblClick = (ev) => {
    if (ev.target instanceof Element && ev.target.closest('button, input, select, a, .mx-win-controls')) {
      return;
    }
    void api.toggleMaximizeWindow?.().then((val) => syncMaxState(Boolean(val)));
  };
  chromeEl?.addEventListener('dblclick', onChromeDblClick);

  void api.isWindowMaximized?.().then((val) => syncMaxState(Boolean(val)));
  const offMax = api.onMaximizedChange?.((val) => syncMaxState(Boolean(val)));

  return () => {
    chromeEl?.removeEventListener('dblclick', onChromeDblClick);
    if (typeof offMax === 'function') offMax();
  };
}
