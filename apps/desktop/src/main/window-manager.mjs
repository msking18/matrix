/**
 * @fileoverview Multi-window Electron manager handling hardened BrowserWindows,
 * HttpOnly SameSite=Strict session cookie injection, pop-outs, and OS Tray keep-alive.
 * Note: Never import 'electron' at top level so pure helpers run under Node.js tests.
 */

const TRAY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAIUlEQVR4nGNg+M9AOqASYqAaGFUQ1YCoBkQ1IKoBUQ0AAH/sAgH1X7kGAAAAAElFTkSuQmCC';

/** Builds a safe loopback URL encoding only `workspaceId`, `view`, and `nodeId` (never `sessionToken`). */
export function buildWindowUrl(baseUrl, opts = {}) {
  const url = new URL('/', baseUrl);
  if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') {
    throw new Error(`Refusing non-loopback Electron window URL host "${url.hostname}"`);
  }
  for (const key of ['workspaceId', 'view', 'nodeId', 'popout']) {
    const val = opts && opts[key] !== undefined ? String(opts[key]).trim() : '';
    if (val && val !== 'false' && val !== '0') url.searchParams.set(key, key === 'popout' ? '1' : val);
  }
  return url.toString();
}

/** Returns `true` if the Matrix daemon should stay alive in the background/tray on window close. */
export function shouldKeepDaemonAlive(status) {
  if (!status || typeof status !== 'object') return false;
  if (status.headless === true) return true;
  return (
    Number(status.activeTurns || 0) > 0 ||
    Number(status.activeSubagents || 0) > 0 ||
    Number(status.activeBgTasks || 0) > 0
  );
}

/** Creates an Electron multi-window + tray lifecycle manager with injected Electron primitives. */
export function createWindowManager({ baseUrl, preloadPath, iconPath, trayIconPath, sessionToken, getDaemonStatus, stopDaemon, electron }) {
  const { BrowserWindow, Tray, Menu, session, ipcMain, shell, nativeImage, app } = electron;
  const windows = new Set();
  const bypassCloseIds = new Set();
  let tray = null;
  let ipcRegistered = false;
  let isQuitting = false;

  async function ensureSessionCookie() {
    if (!sessionToken || !session?.defaultSession?.cookies?.set) return;
    await session.defaultSession.cookies.set({
      url: baseUrl,
      name: 'matrix_session',
      value: sessionToken,
      httpOnly: true,
      sameSite: 'strict',
      path: '/',
    });
  }

  function restoreWindows() {
    const alive = [...windows].filter((w) => !w.isDestroyed?.());
    if (alive.length === 0) {
      void openWindow();
      return;
    }
    for (const win of alive) { if (win.isMinimized?.()) win.restore?.(); win.show?.(); win.focus?.(); }
  }

  function ensureTray() {
    if (tray || !Tray) return tray;
    const trayPath = trayIconPath || iconPath;
    const fromFile = trayPath && nativeImage?.createFromPath ? nativeImage.createFromPath(trayPath) : null;
    const icon = fromFile && !fromFile.isEmpty?.()
      ? fromFile
      : (nativeImage?.createFromDataURL?.(TRAY_PNG_DATA_URL) ?? nativeImage?.createEmpty?.() ?? '');
    tray = new Tray(icon);
    tray.setToolTip?.('Matrix — Persistent Daemon Active');
    if (Menu?.buildFromTemplate) {
      tray.setContextMenu?.(
        Menu.buildFromTemplate([
          { label: 'Show Matrix', click: () => restoreWindows() },
          { type: 'separator' },
          { label: 'Quit Matrix', click: () => { void quitAll(); } },
        ]),
      );
    }
    tray.on?.('click', () => restoreWindows());
    tray.on?.('double-click', () => restoreWindows());
    return tray;
  }

  function applyClosePolicy(win, ev, status) {
    if (!shouldKeepDaemonAlive(status)) return false;
    ev?.preventDefault?.();
    ensureTray();
    win.hide?.();
    return true;
  }

  function handleWindowClose(win, ev) {
    if (isQuitting || bypassCloseIds.has(win.id)) { bypassCloseIds.delete(win.id); return; }
    const otherActive = [...windows].some(
      (w) => w !== win && !w.isDestroyed?.() && (w.isVisible?.() !== false || Boolean(tray)),
    );
    if (otherActive) return;

    const statusOrPromise = getDaemonStatus?.();
    if (statusOrPromise && typeof statusOrPromise.then === 'function') {
      ev.preventDefault?.();
      void statusOrPromise
        .then((status) => {
          if (!applyClosePolicy(win, null, status)) { bypassCloseIds.add(win.id); win.close?.(); }
        })
        .catch(() => { bypassCloseIds.add(win.id); win.close?.(); });
      return;
    }
    applyClosePolicy(win, ev, statusOrPromise);
  }

  async function openWindow(opts = {}) {
    await ensureSessionCookie();
    const isPopout = Boolean(opts?.popout || opts?.view || opts?.nodeId);
    const win = new BrowserWindow({
      width: isPopout ? 1200 : 1440, height: isPopout ? 820 : 920, minWidth: 1024, minHeight: 680,
      ...(iconPath ? { icon: iconPath } : {}),
      frame: false, show: false, backgroundColor: '#0F0E0D', title: 'Matrix — Multi-LLM Agentic Workbench',
      webPreferences: {
        contextIsolation: true, sandbox: true, nodeIntegration: false,
        webSecurity: true, allowRunningInsecureContent: false, preload: preloadPath,
      },
    });
    windows.add(win);
    win.once?.('ready-to-show', () => { if (!isPopout) win.maximize?.(); win.show?.(); });
    win.on?.('maximize', () => win.webContents?.send?.('window:maximized', true));
    win.on?.('unmaximize', () => win.webContents?.send?.('window:maximized', false));
    win.webContents?.setWindowOpenHandler?.(({ url }) => {
      if (/^https?:\/\//i.test(url) && !url.startsWith(baseUrl)) void shell?.openExternal?.(url);
      return { action: 'deny' };
    });
    if (process.env.MATRIX_DEVTOOLS === '1') win.webContents?.openDevTools?.({ mode: 'detach' });
    win.on?.('close', (ev) => handleWindowClose(win, ev));
    win.on?.('closed', () => { windows.delete(win); });
    await win.loadURL(buildWindowUrl(baseUrl, opts));
    return win;
  }

  function registerIpcHandlers() {
    if (ipcRegistered || !ipcMain?.handle) return;
    ipcRegistered = true;
    ipcMain.handle('window:minimize', (ev) => { BrowserWindow.fromWebContents(ev.sender)?.minimize(); });
    ipcMain.handle('window:toggleMaximize', (ev) => {
      const w = BrowserWindow.fromWebContents(ev.sender);
      if (!w) return false;
      if (w.isMaximized()) w.unmaximize();
      else w.maximize();
      return w.isMaximized();
    });
    ipcMain.handle('window:isMaximized', (ev) => Boolean(BrowserWindow.fromWebContents(ev.sender)?.isMaximized()));
    const isAnyWindowFocused = () => [...windows].some((w) => (
      !w.isDestroyed?.()
      && !w.isMinimized?.()
      && (typeof w.isVisible !== 'function' || w.isVisible())
      && Boolean(w.isFocused?.())
    ));
    ipcMain.handle('window:isFocused', () => isAnyWindowFocused());
    ipcMain.handle('shell:openExternal', async (_ev, rawUrl) => {
      const url = String(rawUrl || '').trim();
      if (!/^https?:\/\//i.test(url)) return { ok: false, error: 'Blocked non-HTTP(S) URL' };
      await shell?.openExternal?.(url);
      return { ok: true, url };
    });
    ipcMain.handle('notification:show', (_ev, payload = {}) => {
      const NotificationCtor = electron?.Notification;
      const anyFocused = isAnyWindowFocused();
      if (!NotificationCtor || (typeof NotificationCtor.isSupported === 'function' && !NotificationCtor.isSupported())) return { shown: false, reason: 'unsupported' };
      if (anyFocused && !payload?.force) return { shown: false, reason: 'focused' };
      const title = String(payload?.title ?? 'Matrix').slice(0, 140);
      const body = String(payload?.body ?? '').slice(0, 300);
      try {
        const notif = new NotificationCtor({ title, body });
        notif.on?.('click', () => {
          restoreWindows();
          const target = [...windows].find((w) => !w.isDestroyed?.());
          if (target) {
            if (target.isMinimized?.()) target.restore?.();
            target.show?.();
            target.focus?.();
            target.webContents?.send?.('notification:clicked', { id: payload?.id ?? null, navTarget: payload?.navTarget ?? null });
          }
        });
        notif.show?.();
        return { shown: true };
      } catch {
        return { shown: false, reason: 'error' };
      }
    });
    ipcMain.handle('window:close', (ev) => { BrowserWindow.fromWebContents(ev.sender)?.close(); });
    ipcMain.handle('daemon:getSessionToken', () => sessionToken);
    ipcMain.handle('window:openPopout', async (_ev, opts = {}) => {
      const win = await openWindow({ ...(opts && typeof opts === 'object' ? opts : {}), popout: true });
      return { windowId: win.id };
    });
    ipcMain.handle('daemon:quit', async () => { await quitAll(); return true; });
  }

  async function quitAll() {
    if (isQuitting) return;
    isQuitting = true;
    if (app) app.isQuitting = true;
    try { await stopDaemon?.(); } catch { /* ignore shutdown race */ }
    for (const win of [...windows]) { try { win.destroy?.(); } catch { /* ignore */ } }
    windows.clear();
    try { tray?.destroy?.(); } catch { /* ignore */ }
    tray = null;
    app?.quit?.();
  }

  return {
    windows,
    openWindow,
    restoreWindows,
    registerIpcHandlers,
    ensureSessionCookie,
    quitAll,
    hasTray: () => Boolean(tray),
    isQuitting: () => isQuitting,
    setQuitting: (val) => { isQuitting = Boolean(val); },
  };
}
