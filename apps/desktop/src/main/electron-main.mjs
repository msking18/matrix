/** @fileoverview Electron main process launching the Matrix Control Plane server and hardened BrowserWindow. */
import { app, BrowserWindow, ipcMain, shell } from 'electron';
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const mainDir = fileURLToPath(new URL('.', import.meta.url));
const desktopDir = resolve(mainDir, '..', '..');
const repoRoot = resolve(desktopDir, '..', '..');
const serverPath = join(desktopDir, 'src', 'server', 'http', 'control-plane-server.ts');
const preloadPath = join(desktopDir, 'src', 'preload', 'electron-preload.cjs');
const port = String(process.env.MATRIX_PORT || '4173');
const baseUrl = `http://127.0.0.1:${port}`;

let serverProc = null;
let mainWin = null;
let ipcRegistered = false;

function stopServer() {
  if (!serverProc || serverProc.killed) return;
  try { serverProc.kill('SIGTERM'); } catch { /* ignore shutdown race */ }
  serverProc = null;
}

function startServer() {
  const nodeBin = process.env.MATRIX_NODE_BIN || 'node';
  const explicitWorkspace = process.env.MATRIX_WORKSPACE_DIR?.trim();
  const childEnv = { ...process.env, MATRIX_HOST: '127.0.0.1', MATRIX_PORT: port };
  if (explicitWorkspace) {
    childEnv.MATRIX_WORKSPACE_DIR = resolve(explicitWorkspace);
  } else {
    delete childEnv.MATRIX_WORKSPACE_DIR;
  }
  const child = spawn(nodeBin, ['--experimental-strip-types', serverPath], {
    cwd: repoRoot,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (chunk) => process.stdout.write(chunk));
  child.stderr?.on('data', (chunk) => process.stderr.write(chunk));
  child.once('exit', (code) => {
    if (serverProc === child) serverProc = null;
    if (code && !app.isQuitting) console.error(`[matrix-electron] ControlPlaneServer exited (${code})`);
  });
  serverProc = child;
  return child;
}

async function waitForHealth(timeoutMs = 15000, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch { /* server still booting */ }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ControlPlaneServer health at ${baseUrl}/api/health`);
}

function registerWindowIpc() {
  if (ipcRegistered) return;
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
  ipcMain.handle('window:close', (ev) => { BrowserWindow.fromWebContents(ev.sender)?.close(); });
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1024,
    minHeight: 680,
    frame: false,
    show: false,
    backgroundColor: '#0F0E0D',
    title: 'Matrix — Multi-LLM Agentic Workbench',
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      preload: preloadPath,
    },
  });
  win.once('ready-to-show', () => {
    win.maximize();
    win.show();
  });
  win.on('maximize', () => win.webContents.send('window:maximized', true));
  win.on('unmaximize', () => win.webContents.send('window:maximized', false));
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url) && !url.startsWith(baseUrl)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  if (process.env.MATRIX_DEVTOOLS === '1') win.webContents.openDevTools({ mode: 'detach' });
  win.on('closed', () => { if (mainWin === win) mainWin = null; });
  mainWin = win;
  void win.loadURL(`${baseUrl}/`);
  return win;
}

app.on('before-quit', () => { app.isQuitting = true; stopServer(); });
app.on('window-all-closed', () => { stopServer(); if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => { if (!mainWin && BrowserWindow.getAllWindows().length === 0) createWindow(); });

app.whenReady().then(async () => {
  registerWindowIpc();
  startServer();
  await waitForHealth(15000, 150);
  createWindow();
}).catch((err) => {
  console.error('[matrix-electron] Boot failed:', err);
  stopServer();
  app.exit(1);
});
