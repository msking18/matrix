/**
 * @fileoverview Electron BrowserWindow security hardening options and strict
 * Content Security Policy builder for Matrix (`apps/desktop`, ADR D10 Layer 6).
 */

/** Hardened Electron `webPreferences` enforcing process isolation and sandboxing. */
export interface HardenedWebPreferences {
  /** Absolute path to the context-isolated Electron preload script. */
  preload: string;
  /** Isolates preload and Electron internals from Renderer JavaScript globals. */
  contextIsolation: true;
  /** Enables Chromium OS-level renderer sandboxing. */
  sandbox: true;
  /** Disables Node.js integration inside the Renderer process. */
  nodeIntegration: false;
  /** Enforces same-origin policy and disables mixed-content bypasses. */
  webSecurity: true;
  /** Blocks loading insecure HTTP scripts or resources from local origins. */
  allowRunningInsecureContent: false;
}

/** Hardened window configuration passed to Electron `BrowserWindow`. */
export interface HardenedBrowserWindowOptions {
  /** Window title displayed in the OS title bar. */
  title: string;
  /** Initial window width in device-independent pixels. */
  width: number;
  /** Initial window height in device-independent pixels. */
  height: number;
  /** Locked-down Chromium `webPreferences` configuration. */
  webPreferences: HardenedWebPreferences;
}

const MATRIX_CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' http://127.0.0.1:11435 http://127.0.0.1:11434; object-src 'none'; base-uri 'self';";

/**
 * Builds hardened `BrowserWindow` options with `contextIsolation: true`,
 * `sandbox: true`, `nodeIntegration: false`, and `webSecurity: true`.
 *
 * @param preloadPath Absolute path to the compiled preload script.
 * @returns Hardened `BrowserWindow` options object.
 */
export function buildHardenedBrowserWindowOptions(
  preloadPath: string,
): HardenedBrowserWindowOptions {
  const trimmed = preloadPath.trim();
  if (trimmed.length === 0) {
    throw new Error('preloadPath must be a non-empty path');
  }

  return {
    title: 'Matrix',
    width: 1440,
    height: 900,
    webPreferences: {
      preload: trimmed,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  };
}

/**
 * Returns the strict Content Security Policy string for the Matrix Renderer,
 * blocking `unsafe-eval`, remote scripts, and arbitrary network connections.
 *
 * @returns Strict CSP directive string.
 */
export function buildContentSecurityPolicy(): string {
  return MATRIX_CONTENT_SECURITY_POLICY;
}
