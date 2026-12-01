/** @fileoverview Live Embedded Headless Browser Preview Pane for the Node Harness. */

const mk = (tag, cls, text, props, css) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (props) for (const [k, v] of Object.entries(props)) { if (k.startsWith('aria-')) n.setAttribute(k, String(v)); else n[k] = v; }
  if (css) Object.assign(n.style, css);
  return n;
};

/** Builds the toggleable Live Embedded Browser Preview split-pane. */
export function buildHarnessBrowserPane({ ctx, onVisibilityChange }) {
  const pane = mk('aside', 'harness-browser-pane is-hidden', null, { 'aria-label': 'Live Browser Preview' });
  let curState = { active: false, status: 'idle', headless: true, serverId: null, currentTool: null, currentUrl: null, lastFrameDataUrl: null, error: null };

  const head = mk('div', 'browser-pane-head');
  const statusWrap = mk('div', 'browser-pane-status');
  const dot = mk('span', 'browser-status-dot');
  const statusLbl = mk('strong', 'mono', 'BROWSER · IDLE', null, { fontSize: '11px', color: 'var(--text-primary)' });
  statusWrap.append(dot, statusLbl);

  const acts = mk('div', null, null, null, { display: 'flex', alignItems: 'center', gap: '4px', flexShrink: '0' });
  const modeBtn = mk('button', 'btn btn-xs btn-ghost', 'Headless', { type: 'button', title: 'Toggle Headless vs Visible Chrome window' });
  const refBtn = mk('button', 'btn btn-xs btn-ghost', '↻', { type: 'button', title: 'Capture fresh screenshot' });
  const popBtn = mk('button', 'btn btn-xs btn-ghost', 'Pop Out ↗', { type: 'button', title: 'Open current URL in system browser' });
  const closeBtn = mk('button', 'modal-close', '×', { type: 'button', 'aria-label': 'Close browser preview' });
  acts.append(modeBtn, refBtn, popBtn, closeBtn);
  head.append(statusWrap, acts);

  const urlBar = mk('div', 'browser-url-bar mono', 'No active page');
  const viewport = mk('div', 'browser-viewport');
  const emptyEl = mk('div', 'empty-state mono', 'Headless browser ready. Waiting for agent browser action...', null, { fontSize: '11px', padding: '16px', textAlign: 'center' });
  const img = mk('img', null, null, { alt: 'Live browser viewport' }, { display: 'none' });
  const actingPill = mk('div', 'browser-acting-pill mono', '', null, { display: 'none' });
  viewport.append(emptyEl, img, actingPill);
  pane.append(head, urlBar, viewport);

  const render = () => {
    const running = curState.status === 'running';
    const isErr = curState.status === 'error';
    dot.className = `browser-status-dot${running ? ' is-running' : isErr ? ' is-error' : ''}`;
    statusLbl.textContent = running ? `AGENT: ${curState.currentTool || 'acting'}...` : isErr ? 'BROWSER · ERROR' : 'BROWSER · IDLE';
    urlBar.textContent = curState.currentUrl || (curState.headless ? 'Headless session (no URL yet)' : 'Visible window session');
    urlBar.title = curState.currentUrl || '';
    modeBtn.textContent = curState.headless !== false ? 'Headless' : 'Visible';
    modeBtn.classList.toggle('btn-primary', curState.headless === false);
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
    if (!ctx?.invokeIpc || !curState.currentUrl) { ctx?.showToast?.('No active URL to pop out yet'); return; }
    void ctx.invokeIpc('browser:popOut', { url: curState.currentUrl }).catch(() => {});
  });

  render();
  return { el: pane, toggle, setOpen, isOpen, update, markIdle: () => { if (curState.status === 'running') update({ status: 'idle', currentTool: null }); } };
}
