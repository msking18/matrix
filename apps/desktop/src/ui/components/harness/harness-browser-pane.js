/** @fileoverview Live Embedded Headless Browser Preview Pane for the Node Harness. */
import { openImageViewerModal } from '../modals/image-viewer-modal.js';

const mk = (tag, cls, text, props, css) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (props) for (const [k, v] of Object.entries(props)) { if (k.startsWith('aria-')) n.setAttribute(k, String(v)); else n[k] = v; }
  if (css) Object.assign(n.style, css);
  return n;
};

const VIEWPORT_OPTS = [
  ['desktop', '1440×900'],
  ['compact', '1280×800'],
  ['fhd', '1920×1080'],
  ['mobile', '390×844'],
];

/** Builds the toggleable Live Embedded Browser Preview split-pane. */
export function buildHarnessBrowserPane({ ctx, onVisibilityChange }) {
  const pane = mk('aside', 'harness-browser-pane is-hidden', null, { 'aria-label': 'Live Browser Preview' });
  let curState = {
    active: false, status: 'idle', headless: true, serverId: null, currentTool: null,
    currentUrl: null, lastFrameDataUrl: null, error: null,
    viewportWidth: 1440, viewportHeight: 900, deviceScaleFactor: 2, viewportPreset: 'desktop',
  };

  const head = mk('div', 'browser-pane-head');
  const statusWrap = mk('div', 'browser-pane-status');
  const dot = mk('span', 'browser-status-dot');
  const statusLbl = mk('strong', 'mono', 'BROWSER · IDLE', null, { fontSize: '11px', color: 'var(--mx-ink-1)' });
  statusWrap.append(dot, statusLbl);

  const acts = mk('div', null, null, null, { display: 'flex', alignItems: 'center', gap: '4px', flexShrink: '0' });
  const resSel = mk('select', 'browser-res-select mono', null, { title: 'Browser viewport resolution', 'aria-label': 'Browser resolution' });
  for (const [val, lbl] of VIEWPORT_OPTS) resSel.append(mk('option', null, lbl, { value: val }));
  resSel.value = curState.viewportPreset;
  const expandBtn = mk('button', 'btn btn-xs btn-ghost', '⤢', { type: 'button', title: 'Inspect full-resolution frame' });
  const modeBtn = mk('button', 'btn btn-xs btn-ghost', 'Headless', { type: 'button', title: 'Toggle Headless vs Visible Chrome window' });
  const refBtn = mk('button', 'btn btn-xs btn-ghost', '↻', { type: 'button', title: 'Capture fresh screenshot' });
  const popBtn = mk('button', 'btn btn-xs btn-ghost', '↗', { type: 'button', title: 'Open current URL in system browser' });
  const closeBtn = mk('button', 'modal-close', '×', { type: 'button', 'aria-label': 'Close browser preview' });
  acts.append(resSel, expandBtn, modeBtn, refBtn, popBtn, closeBtn);
  head.append(statusWrap, acts);

  const urlBar = mk('form', 'browser-url-bar');
  const urlInput = mk('input', 'browser-url-input mono', null, { type: 'url', placeholder: 'https://... (Enter to browse)', 'aria-label': 'Browser URL' });
  const goBtn = mk('button', 'btn btn-xs btn-ghost', 'Go', { type: 'submit' });
  urlBar.append(urlInput, goBtn);

  const viewport = mk('div', 'browser-viewport');
  const emptyEl = mk('div', 'empty-state mono', 'Headless browser ready. Enter a URL or wait for agent action...', null, { fontSize: '11px', padding: '16px', textAlign: 'center' });
  const img = mk('img', null, null, { alt: 'Live browser viewport', title: 'Click to inspect full resolution' }, { display: 'none', cursor: 'zoom-in' });
  const actingPill = mk('div', 'browser-acting-pill mono', '', null, { display: 'none' });
  viewport.append(emptyEl, img, actingPill);
  pane.append(head, urlBar, viewport);

  const openFrameLightbox = () => {
    if (!curState.lastFrameDataUrl) return;
    const meta = `${curState.viewportWidth || 1440}×${curState.viewportHeight || 900} @ ${curState.deviceScaleFactor || 2}x`;
    openImageViewerModal(ctx, { src: curState.lastFrameDataUrl, title: curState.currentUrl || 'Browser Frame', meta });
  };

  const render = () => {
    const running = curState.status === 'running';
    const isErr = curState.status === 'error';
    dot.className = `browser-status-dot${running ? ' is-running' : isErr ? ' is-error' : ''}`;
    statusLbl.textContent = running ? `AGENT: ${curState.currentTool || 'acting'}...` : isErr ? 'BROWSER · ERROR' : 'BROWSER · IDLE';
    if (document.activeElement !== urlInput) urlInput.value = curState.currentUrl || '';
    urlInput.title = curState.currentUrl || '';
    if (curState.viewportPreset && VIEWPORT_OPTS.some(([v]) => v === curState.viewportPreset)) resSel.value = curState.viewportPreset;
    modeBtn.textContent = curState.headless !== false ? 'Headless' : 'Visible';
    modeBtn.classList.toggle('btn-primary', curState.headless === false);
    expandBtn.disabled = !curState.lastFrameDataUrl;
    if (curState.lastFrameDataUrl) {
      img.src = curState.lastFrameDataUrl;
      img.style.display = 'block';
      emptyEl.style.display = 'none';
    } else {
      img.style.display = 'none';
      emptyEl.style.display = '';
      if (curState.error) emptyEl.textContent = `Browser error: ${curState.error}`;
    }
    actingPill.style.display = running ? '' : 'none';
    actingPill.textContent = `Running ${curState.currentTool || 'tool'}...`;
  };

  const update = (next) => {
    if (!next || typeof next !== 'object') return;
    curState = { ...curState, ...next };
    render();
  };

  const isOpen = () => !pane.classList.contains('is-hidden');
  const setOpen = (open) => {
    pane.classList.toggle('is-hidden', !open);
    onVisibilityChange?.(Boolean(open));
    if (open && ctx?.invokeIpc) void ctx.invokeIpc('browser:getState').then((s) => update(s)).catch(() => {});
    return Boolean(open);
  };
  const toggle = () => setOpen(!isOpen());

  const openUrl = (rawUrl) => {
    const clean = String(rawUrl || '').trim();
    if (!clean) return;
    setOpen(true);
    update({ status: 'running', currentTool: 'navigate', currentUrl: clean, error: null });
    urlInput.value = clean;
    if (!ctx?.invokeIpc) return;
    goBtn.disabled = true;
    void ctx.invokeIpc('browser:navigate', { url: clean, preset: resSel.value })
      .then((s) => update(s))
      .catch((e) => {
        const msg = e instanceof Error ? e.message : String(e);
        update({ status: 'error', currentTool: null, error: msg });
        ctx?.showToast?.(msg, 'error');
      })
      .finally(() => { goBtn.disabled = false; });
  };

  urlBar.addEventListener('submit', (ev) => { ev.preventDefault(); openUrl(urlInput.value); });
  resSel.addEventListener('change', () => {
    if (!ctx?.invokeIpc) return;
    void ctx.invokeIpc('browser:setViewport', { preset: resSel.value, serverId: curState.serverId || undefined })
      .then((s) => update(s))
      .catch((e) => ctx?.showToast?.(e instanceof Error ? e.message : String(e), 'error'));
  });
  expandBtn.addEventListener('click', openFrameLightbox);
  img.addEventListener('click', openFrameLightbox);
  closeBtn.addEventListener('click', () => setOpen(false));
  refBtn.addEventListener('click', () => {
    if (!ctx?.invokeIpc) return;
    refBtn.disabled = true;
    void ctx.invokeIpc('browser:refreshFrame', { serverId: curState.serverId || undefined })
      .then((s) => update(s))
      .catch((e) => ctx?.showToast?.(e instanceof Error ? e.message : String(e), 'error'))
      .finally(() => { refBtn.disabled = false; });
  });
  modeBtn.addEventListener('click', () => {
    if (!ctx?.invokeIpc) return;
    const nextHeadless = curState.headless === false;
    void ctx.invokeIpc('browser:setHeadless', { headless: nextHeadless, serverId: curState.serverId || undefined })
      .then((s) => { update(s); ctx?.showToast?.(nextHeadless ? 'Browser set to Headless (in-app preview)' : 'Browser set to Visible Window (takes effect on next action)'); })
      .catch((e) => ctx?.showToast?.(e instanceof Error ? e.message : String(e), 'error'));
  });
  popBtn.addEventListener('click', () => {
    if (!curState.currentUrl) { ctx?.showToast?.('No active URL to pop out yet'); return; }
    if (window.matrixDesktop?.openExternalUrl) { void window.matrixDesktop.openExternalUrl(curState.currentUrl).catch(() => {}); return; }
    if (ctx?.invokeIpc) void ctx.invokeIpc('browser:popOut', { url: curState.currentUrl }).catch(() => {});
  });

  render();
  return { el: pane, toggle, setOpen, isOpen, openUrl, update, markIdle: () => { if (curState.status === 'running') update({ status: 'idle', currentTool: null }); } };
}
