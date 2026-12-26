/**
 * @fileoverview Shared browser viewport presets, normalization, and user-initiated
 * navigation URL validation for the in-built Matrix browser preview pane.
 */

/** Normalized browser viewport configuration used for headless/Electron rendering. */
export interface BrowserViewport {
  width: number;
  height: number;
  deviceScaleFactor: number;
  preset?: string;
}

/** Named viewport presets exposed by the browser preview pane. */
export const BROWSER_VIEWPORT_PRESETS: Readonly<Record<string, BrowserViewport>> = {
  desktop: { width: 1440, height: 900, deviceScaleFactor: 2, preset: 'desktop' },
  compact: { width: 1280, height: 800, deviceScaleFactor: 2, preset: 'compact' },
  fhd: { width: 1920, height: 1080, deviceScaleFactor: 1, preset: 'fhd' },
  mobile: { width: 390, height: 844, deviceScaleFactor: 2, preset: 'mobile' },
};

/** Default crisp HiDPI desktop viewport for screenshots and browsing. */
export const DEFAULT_BROWSER_VIEWPORT: BrowserViewport = { ...BROWSER_VIEWPORT_PRESETS.desktop! };

const clamp = (val: unknown, fallback: number, min: number, max: number): number => {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
};

/** Clamps arbitrary viewport inputs (or named preset) to safe dimensions and DPR. */
export function normalizeBrowserViewport(input?: Partial<BrowserViewport> | null): BrowserViewport {
  const presetKey = typeof input?.preset === 'string' ? input.preset.trim().toLowerCase() : '';
  const base = (presetKey && BROWSER_VIEWPORT_PRESETS[presetKey]) || DEFAULT_BROWSER_VIEWPORT;
  return {
    width: clamp(input?.width, base.width, 320, 2560),
    height: clamp(input?.height, base.height, 320, 2160),
    deviceScaleFactor: clamp(input?.deviceScaleFactor, base.deviceScaleFactor, 1, 2),
    preset: presetKey && BROWSER_VIEWPORT_PRESETS[presetKey] ? presetKey : (input?.width || input?.height ? 'custom' : base.preset),
  };
}

/** Returns `true` when `hostname` refers to a local loopback interface. */
export function isLoopbackHostname(hostname: string): boolean {
  const h = String(hostname ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

function isNonLoopbackPrivateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h === '0.0.0.0' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:')) return true;
  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;
  const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
  return a === 10 || (a === 169 && b === 254) || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

/**
 * Validates a URL explicitly clicked or typed by the user in the browser pane.
 * Permits loopback dev servers except Matrix's own control-plane port, while blocking
 * non-HTTP(S) schemes, embedded credentials, punycode spoofs, and private LAN/metadata hosts.
 */
export function validateUserBrowserUrl(rawUrl: string, blockedControlPlanePort?: number): URL {
  let parsed: URL;
  try { parsed = new URL(String(rawUrl ?? '').trim()); } catch { throw new Error(`Invalid URL: "${rawUrl}"`); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Blocked non-HTTP(S) URL protocol "${parsed.protocol}".`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Blocked URL with embedded credentials (spoof guard).');
  }
  const host = parsed.hostname.toLowerCase();
  if (host.split('.').some((lbl) => lbl.startsWith('xn--'))) {
    throw new Error(`Blocked punycode/IDN lookalike host "${parsed.hostname}" (spoof guard).`);
  }
  if (isLoopbackHostname(host)) {
    const portNum = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
    if (blockedControlPlanePort && portNum === Number(blockedControlPlanePort)) {
      throw new Error(`Blocked navigating browser preview to Matrix control-plane port (${blockedControlPlanePort}).`);
    }
    return parsed;
  }
  if (isNonLoopbackPrivateHost(host)) {
    throw new Error(`Blocked private or reserved host "${parsed.hostname}" (SSRF guard).`);
  }
  return parsed;
}
