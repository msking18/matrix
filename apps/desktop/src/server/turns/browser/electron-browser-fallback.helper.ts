/**
 * @fileoverview Built-in Electron offscreen `BrowserWindow` fallback for web browsing
 * when no external Chromium binary is installed (e.g., macOS Safari-only or minimal Linux).
 * Uses an ephemeral in-memory partition, blocks downloads/permissions/popups, enforces
 * the network blocklist/allowlist, and wipes cookies/cache on close (MX-133).
 */
import { randomUUID } from 'node:crypto';
import { isHostBlockedByPolicy } from './browser-policy.helper.ts';

export interface ElectronBrowseOptions {
  url: string;
  timeoutMs?: number;
  captureScreenshot?: boolean;
  proxyUrl?: string;
  networkBlocklist?: readonly string[];
  networkAllowlist?: readonly string[];
  ephemeralSessions?: boolean;
  viewport?: { width?: number; height?: number };
}

interface ElectronModuleShape {
  BrowserWindow?: new (opts: Record<string, unknown>) => {
    loadURL(url: string): Promise<void>;
    webContents: {
      executeJavaScript(code: string): Promise<unknown>;
      capturePage(): Promise<{ toDataURL(): string }>;
      setWindowOpenHandler(handler: () => { action: 'deny' }): void;
    };
    destroy(): void;
  };
  session?: {
    fromPartition(partition: string, opts?: { cache?: boolean }): {
      setProxy(cfg: { proxyRules: string }): Promise<void>;
      setPermissionRequestHandler(handler: (_wc: unknown, _perm: unknown, cb: (allowed: boolean) => void) => void): void;
      on(event: string, listener: (_e: unknown, item: { cancel(): void }) => void): void;
      webRequest: {
        onBeforeRequest(listener: (details: { url: string }, cb: (res: { cancel: boolean }) => void) => void): void;
      };
      clearStorageData(): Promise<void>;
      clearCache(): Promise<void>;
    };
  };
}

/**
 * Renders a public URL in an ephemeral offscreen Electron `BrowserWindow`.
 * Returns `null` when not running inside an Electron main process.
 */
export async function runElectronOffscreenBrowse(
  opts: ElectronBrowseOptions,
): Promise<{ html: string; screenshotDataUrl?: string } | null> {
  if (!process.versions?.electron) return null;

  let electronMod: ElectronModuleShape;
  try {
    electronMod = (await import('electron')) as unknown as ElectronModuleShape;
  } catch {
    return null;
  }
  const { BrowserWindow, session } = electronMod;
  if (!BrowserWindow || !session) return null;

  const partition = opts.ephemeralSessions === false
    ? 'matrix-agent-browser'
    : `temp-mx-${randomUUID()}`;
  const ses = session.fromPartition(partition, { cache: opts.ephemeralSessions === false });

  if (opts.proxyUrl) {
    await ses.setProxy({ proxyRules: opts.proxyUrl });
  }
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  ses.on('will-download', (_e, item) => item.cancel());
  ses.webRequest.onBeforeRequest((details, cb) => {
    try {
      const parsed = new URL(details.url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        cb({ cancel: true });
        return;
      }
      const check = isHostBlockedByPolicy(parsed.hostname, opts.networkBlocklist, opts.networkAllowlist);
      cb({ cancel: check.blocked });
    } catch {
      cb({ cancel: true });
    }
  });

  const win = new BrowserWindow({
    show: false,
    width: opts.viewport?.width ?? 1440,
    height: opts.viewport?.height ?? 900,
    webPreferences: {
      session: ses,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      javascript: true,
      webSecurity: true,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  const timeoutMs = opts.timeoutMs ?? 15_000;
  try {
    await Promise.race([
      win.loadURL(opts.url),
      new Promise<never>((_, reject) => {
        const t = setTimeout(() => reject(new Error('Electron browse timed out.')), timeoutMs);
        t.unref?.();
      }),
    ]);
    const html = String(await win.webContents.executeJavaScript('document.documentElement.outerHTML'));
    let screenshotDataUrl: string | undefined;
    if (opts.captureScreenshot) {
      const img = await win.webContents.capturePage();
      screenshotDataUrl = img.toDataURL();
    }
    return { html, ...(screenshotDataUrl ? { screenshotDataUrl } : {}) };
  } finally {
    if (opts.ephemeralSessions !== false) {
      await ses.clearStorageData().catch(() => undefined);
      await ses.clearCache().catch(() => undefined);
    }
    win.destroy();
  }
}
