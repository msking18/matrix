/** @fileoverview Electron main process attaching to the persistent Matrix daemon and multi-window manager. */
import { app, BrowserWindow, Menu, Notification, Tray, ipcMain, nativeImage, session, shell } from 'electron';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readLiveDaemonLock, resolveDaemonLockPath } from '../server/daemon/daemon-lock.ts';
import { probeDaemonHealth, stopMatrixDaemon } from '../server/daemon/daemon-probe.helper.ts';
import { createWindowManager } from './window-manager.mjs';

const mainDir = fileURLToPath(new URL('.', import.meta.url));
const isPackaged = Boolean(app.isPackaged);
const bundledDaemonPath = resolve(mainDir, '..', 'daemon', 'matrix-daemon.mjs');
const isCompiledDist = !isPackaged && existsSync(bundledDaemonPath);

function resolveRuntimePaths() {
  if (isPackaged) {
    const resDir = process.resourcesPath;
    const nodeName = process.platform === 'win32' ? 'node.exe' : 'node';
    const iconName = process.platform === 'win32' ? 'icon.ico' : 'icon.png';
    return {
      nodeBin: process.env.MATRIX_NODE_BIN || join(resDir, 'runtime', nodeName),
      daemonPath: join(resDir, 'app', 'daemon', 'matrix-daemon.mjs'),
      preloadPath: join(mainDir, 'electron-preload.cjs'),
      iconPath: join(resDir, 'icons', iconName),
      trayIconPath: join(resDir, 'icons', 'tray-icon.png'),
      spawnCwd: homedir(),
      uiDir: join(resDir, 'app', 'ui'),
      skillsDir: join(resDir, 'app', 'daemon', 'builtin-skills'),
      workerPath: join(resDir, 'app', 'daemon', 'plugin-worker-runner.mjs'),
    };
  }
  if (isCompiledDist) {
    const rootDir = resolve(mainDir, '..', '..');
    return {
      nodeBin: process.env.MATRIX_NODE_BIN || 'node',
      daemonPath: bundledDaemonPath,
      preloadPath: join(mainDir, 'electron-preload.cjs'),
      iconPath: join(rootDir, 'resources', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
      trayIconPath: join(rootDir, 'resources', 'tray-icon.png'),
      spawnCwd: rootDir,
      uiDir: join(rootDir, 'dist', 'ui'),
      skillsDir: join(rootDir, 'dist', 'daemon', 'builtin-skills'),
      workerPath: join(rootDir, 'dist', 'daemon', 'plugin-worker-runner.mjs'),
    };
  }
  const desktopDir = resolve(mainDir, '..', '..');
  const repoRoot = resolve(desktopDir, '..', '..');
  return {
    nodeBin: process.env.MATRIX_NODE_BIN || 'node',
    daemonPath: join(desktopDir, 'src', 'server', 'daemon', 'matrix-daemon.ts'),
    preloadPath: join(desktopDir, 'src', 'preload', 'electron-preload.cjs'),
    iconPath: join(repoRoot, 'resources', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    trayIconPath: join(repoRoot, 'resources', 'tray-icon.png'),
    spawnCwd: repoRoot,
    uiDir: null,
    skillsDir: null,
    workerPath: null,
  };
}

const runtimePaths = resolveRuntimePaths();
const lockPath = resolveDaemonLockPath(process.env.MATRIX_DAEMON_LOCK_PATH);
const port = String(process.env.MATRIX_PORT || '4173');
const keepAliveEnabled = process.env.MATRIX_KEEP_ALIVE !== 'false';

let spawnedChild = null;
let windowManager = null;
let daemonStopped = false;

if (process.platform === 'win32' && typeof app.setAppUserModelId === 'function') {
  app.setAppUserModelId('matrix.agent.harness');
}

async function ensureDaemonLock() {
  const existing = readLiveDaemonLock(lockPath);
  if (existing && (await probeDaemonHealth(existing))) return existing;

  const explicitWorkspace = process.env.MATRIX_WORKSPACE_DIR?.trim();
  const childEnv = {
    ...process.env,
    MATRIX_HOST: '127.0.0.1',
    MATRIX_PORT: port,
    MATRIX_DAEMON_LOCK_PATH: lockPath,
    MATRIX_HEADLESS: process.env.MATRIX_HEADLESS === 'true' ? 'true' : 'false',
    ...(runtimePaths.uiDir ? { MATRIX_UI_DIR: runtimePaths.uiDir } : {}),
    ...(runtimePaths.skillsDir ? { MATRIX_BUILTIN_SKILLS_DIR: runtimePaths.skillsDir } : {}),
    ...(runtimePaths.workerPath ? { MATRIX_PLUGIN_WORKER_PATH: runtimePaths.workerPath } : {}),
  };
  if (isPackaged) {
    childEnv.MATRIX_ENV = 'production';
    delete childEnv.MATRIX_SEED_DEMO;
  }
  if (explicitWorkspace) childEnv.MATRIX_WORKSPACE_DIR = resolve(explicitWorkspace);
  else delete childEnv.MATRIX_WORKSPACE_DIR;

  const spawnArgs = runtimePaths.daemonPath.endsWith('.ts')
    ? ['--experimental-strip-types', runtimePaths.daemonPath]
    : [runtimePaths.daemonPath];
  const child = spawn(runtimePaths.nodeBin, spawnArgs, {
    cwd: runtimePaths.spawnCwd,
    env: childEnv,
    detached: keepAliveEnabled,
    windowsHide: keepAliveEnabled,
    stdio: keepAliveEnabled ? 'ignore' : ['ignore', 'pipe', 'pipe'],
  });
  let childExited = false;
  let exitCode = null;
  if (!keepAliveEnabled) {
    child.stdout?.on('data', (chunk) => process.stdout.write(chunk));
    child.stderr?.on('data', (chunk) => process.stderr.write(chunk));
  }
  child.once('exit', (code) => {
    childExited = true;
    exitCode = code;
    if (spawnedChild === child) spawnedChild = null;
  });
  if (keepAliveEnabled) child.unref();
  spawnedChild = child;

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const lock = readLiveDaemonLock(lockPath);
    if (lock && (await probeDaemonHealth(lock, 500))) return lock;
    if (childExited) throw new Error(`Matrix daemon exited prematurely (${exitCode ?? 'unknown'})`);
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for Matrix daemon health (lockPath=${lockPath})`);
}

async function fetchDaemonStatus(baseUrl, sessionToken) {
  try {
    const res = await fetch(`${baseUrl}/api/daemon/status`, {
      headers: { Authorization: `Bearer ${sessionToken}` },
    });
    if (!res.ok) return { headless: false, activeTurns: 0, activeSubagents: 0, activeBgTasks: 0 };
    const data = await res.json();
    const workspaces = Array.isArray(data.workspaces) ? data.workspaces : [];
    const activeTurns = Math.max(
      Number(data.activeTurns || 0),
      workspaces.reduce((sum, w) => sum + Number(w?.activeTurns || 0), 0),
    );
    const activeSubagents = workspaces.reduce((sum, w) => sum + Number(w?.activeSubagents || 0), 0);
    const activeBgTasks = workspaces.reduce((sum, w) => sum + Number(w?.activeBgTasks || 0), 0);
    return { headless: Boolean(data.headless), activeTurns, activeSubagents, activeBgTasks };
  } catch {
    return { headless: false, activeTurns: 0, activeSubagents: 0, activeBgTasks: 0 };
  }
}

async function stopDaemon() {
  if (daemonStopped) return;
  daemonStopped = true;
  try {
    await stopMatrixDaemon(lockPath);
  } catch {
    /* fallback below */
  }
  if (spawnedChild && !spawnedChild.killed) {
    try { spawnedChild.kill('SIGTERM'); } catch { /* ignore */ }
    spawnedChild = null;
  }
}

app.on('before-quit', () => {
  app.isQuitting = true;
  windowManager?.setQuitting(true);
});

app.on('window-all-closed', () => {
  void stopDaemon().finally(() => {
    if (process.platform !== 'darwin') app.quit();
  });
});

app.on('activate', () => {
  windowManager?.restoreWindows();
});

app.whenReady().then(async () => {
  const lock = await ensureDaemonLock();
  const baseUrl = `http://${lock.host}:${lock.port}`;
  windowManager = createWindowManager({
    baseUrl,
    preloadPath: runtimePaths.preloadPath,
    iconPath: runtimePaths.iconPath,
    trayIconPath: runtimePaths.trayIconPath,
    sessionToken: lock.sessionToken,
    getDaemonStatus: () => fetchDaemonStatus(baseUrl, lock.sessionToken),
    stopDaemon,
    electron: { app, BrowserWindow, Notification, Tray, Menu, nativeImage, session, ipcMain, shell },
  });
  windowManager.registerIpcHandlers();
  await windowManager.ensureSessionCookie();
  await windowManager.openWindow();
}).catch((err) => {
  console.error('[matrix-electron] Boot failed:', err);
  void stopDaemon().finally(() => app.exit(1));
});
