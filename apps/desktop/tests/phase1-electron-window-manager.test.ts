import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { buildWindowUrl, createWindowManager, shouldKeepDaemonAlive } from '../src/main/window-manager.mjs';

function createMockElectron() {
  const cookiesSetCalls: Array<Record<string, unknown>> = [];
  const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
  const createdWindows: MockBrowserWindow[] = [];
  const createdTrays: MockTray[] = [];
  let nextWinId = 100;
  let quitCalls = 0;

  class MockWebContents extends EventEmitter {
    setWindowOpenHandler() {}
    send() {}
    openDevTools() {}
  }

  class MockBrowserWindow extends EventEmitter {
    static all: MockBrowserWindow[] = [];
    static fromWebContents(wc: unknown) { return MockBrowserWindow.all.find((w) => w.webContents === wc) ?? null; }
    id = ++nextWinId;
    options: Record<string, unknown>;
    webContents = new MockWebContents();
    loadedUrls: string[] = [];
    visible = false;
    maximized = false;
    destroyed = false;
    constructor(options: Record<string, unknown>) {
      super();
      this.options = options;
      MockBrowserWindow.all.push(this);
      createdWindows.push(this);
    }
    async loadURL(url: string) { this.loadedUrls.push(url); }
    show() { this.visible = true; }
    hide() { this.visible = false; }
    focus() {}
    maximize() { this.maximized = true; }
    unmaximize() { this.maximized = false; }
    minimize() {}
    isMaximized() { return this.maximized; }
    isVisible() { return this.visible; }
    isDestroyed() { return this.destroyed; }
    close() {
      let prevented = false;
      this.emit('close', { preventDefault: () => { prevented = true; } });
      if (!prevented) this.destroy();
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      MockBrowserWindow.all = MockBrowserWindow.all.filter((w) => w !== this);
      this.emit('closed');
    }
  }

  class MockTray extends EventEmitter {
    menu: unknown = null;
    tooltip = '';
    destroyed = false;
    constructor() { super(); createdTrays.push(this); }
    setToolTip(tip: string) { this.tooltip = tip; }
    setContextMenu(menu: unknown) { this.menu = menu; }
    destroy() { this.destroyed = true; }
  }

  return {
    cookiesSetCalls, ipcHandlers, createdWindows, createdTrays,
    getQuitCalls: () => quitCalls,
    electron: {
      BrowserWindow: MockBrowserWindow,
      Tray: MockTray,
      Menu: { buildFromTemplate: (items: unknown[]) => items },
      nativeImage: { createFromDataURL: (url: string) => ({ url }), createEmpty: () => ({ empty: true }) },
      session: { defaultSession: { cookies: { set: async (d: Record<string, unknown>) => { cookiesSetCalls.push(d); } } } },
      ipcMain: { handle: (ch: string, fn: (...a: unknown[]) => unknown) => { ipcHandlers.set(ch, fn); } },
      shell: { openExternal: async () => {} },
      app: { isQuitting: false, quit: () => { quitCalls += 1; } },
    },
  };
}

test('buildWindowUrl encodes workspaceId/view/nodeId and never leaks tokens', () => {
  const url = buildWindowUrl('http://127.0.0.1:4173', { workspaceId: 'ws-1', view: 'harness', nodeId: 'n-2' });
  assert.equal(url, 'http://127.0.0.1:4173/?workspaceId=ws-1&view=harness&nodeId=n-2');
  assert.equal(url.includes('token'), false);
  const leaked = buildWindowUrl('http://127.0.0.1:4173', {
    workspaceId: 'ws-1', sessionToken: 'secret-tok', token: 'secret-tok',
  } as Record<string, string>);
  assert.equal(leaked.includes('secret-tok'), false);
});

test('shouldKeepDaemonAlive keeps daemon alive for active work or headless start', () => {
  assert.equal(shouldKeepDaemonAlive({ headless: false, activeTurns: 0, activeSubagents: 0, activeBgTasks: 0 }), false);
  assert.equal(shouldKeepDaemonAlive({ headless: false, activeTurns: 1, activeSubagents: 0, activeBgTasks: 0 }), true);
  assert.equal(shouldKeepDaemonAlive({ headless: false, activeTurns: 0, activeSubagents: 1, activeBgTasks: 0 }), true);
  assert.equal(shouldKeepDaemonAlive({ headless: false, activeTurns: 0, activeSubagents: 0, activeBgTasks: 1 }), true);
  assert.equal(shouldKeepDaemonAlive({ headless: true, activeTurns: 0, activeSubagents: 0, activeBgTasks: 0 }), true);
});

test('createWindowManager injects HttpOnly SameSite=Strict cookie, handles IPC popouts, and hides to tray', async () => {
  const mock = createMockElectron();
  let status = { headless: false, activeTurns: 1, activeSubagents: 0, activeBgTasks: 0 };
  let stopDaemonCalls = 0;

  const manager = createWindowManager({
    baseUrl: 'http://127.0.0.1:4173',
    preloadPath: '/abs/electron-preload.cjs',
    sessionToken: 'super-secret-session-token',
    getDaemonStatus: async () => status,
    stopDaemon: async () => { stopDaemonCalls += 1; },
    electron: mock.electron,
  });
  manager.registerIpcHandlers();

  const mainWin = await manager.openWindow();
  mainWin.emit('ready-to-show');
  assert.deepEqual(mock.cookiesSetCalls[0], {
    url: 'http://127.0.0.1:4173', name: 'matrix_session', value: 'super-secret-session-token',
    httpOnly: true, sameSite: 'strict', path: '/',
  });
  assert.equal(mainWin.loadedUrls[0], 'http://127.0.0.1:4173/');
  assert.deepEqual(mainWin.options.webPreferences, {
    contextIsolation: true, sandbox: true, nodeIntegration: false,
    webSecurity: true, allowRunningInsecureContent: false, preload: '/abs/electron-preload.cjs',
  });

  assert.equal(await mock.ipcHandlers.get('daemon:getSessionToken')?.({}), 'super-secret-session-token');
  const popoutRes = (await mock.ipcHandlers.get('window:openPopout')?.({}, {
    workspaceId: 'ws-2', view: 'dag', nodeId: 'n-9',
  })) as { windowId: number };
  assert.equal(typeof popoutRes.windowId, 'number');
  assert.equal(manager.windows.size, 2);
  assert.equal(mock.createdWindows[1].loadedUrls[0], 'http://127.0.0.1:4173/?workspaceId=ws-2&view=dag&nodeId=n-9&popout=1');

  mock.createdWindows[1].close();
  assert.equal(manager.windows.size, 1);

  mainWin.close();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(mainWin.isDestroyed(), false);
  assert.equal(mainWin.isVisible(), false);
  assert.equal(mock.createdTrays.length, 1);
  assert.equal(stopDaemonCalls, 0);

  status = { headless: false, activeTurns: 0, activeSubagents: 0, activeBgTasks: 0 };
  manager.restoreWindows();
  assert.equal(mainWin.isVisible(), true);
  mainWin.close();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(mainWin.isDestroyed(), true);
  assert.equal(manager.windows.size, 0);

  assert.equal(await mock.ipcHandlers.get('daemon:quit')?.({}), true);
  assert.equal(stopDaemonCalls, 1);
  assert.equal(mock.getQuitCalls(), 1);
});

test('electron-preload.cjs exposes getSessionToken, openPopoutWindow, and quitDaemon over IPC', async () => {
  const require = createRequire(import.meta.url);
  const Module = require('node:module');
  const origLoad = Module._load;
  const invoked: Array<{ channel: string; args: unknown[] }> = [];
  let exposedApi: Record<string, (...a: unknown[]) => unknown> | null = null;
  Module._load = (request: string, parent: unknown, isMain: boolean) => {
    if (request === 'electron') {
      return {
        contextBridge: { exposeInMainWorld: (_k: string, api: Record<string, (...a: unknown[]) => unknown>) => { exposedApi = api; } },
        ipcRenderer: {
          invoke: async (channel: string, ...args: unknown[]) => { invoked.push({ channel, args }); return channel; },
          on: () => {}, removeListener: () => {},
        },
      };
    }
    return origLoad(request, parent, isMain);
  };
  try {
    const preloadFile = require.resolve('../src/preload/electron-preload.cjs');
    delete require.cache[preloadFile];
    require(preloadFile);
  } finally {
    Module._load = origLoad;
  }
  assert.ok(exposedApi);
  await exposedApi.getSessionToken();
  await exposedApi.openPopoutWindow({ workspaceId: 'ws-1', view: 'dag' });
  await exposedApi.quitDaemon();
  assert.deepEqual(invoked.map((x) => x.channel), ['daemon:getSessionToken', 'window:openPopout', 'daemon:quit']);
});
