/**
 * @fileoverview Shared browser & network egress safety policy helpers:
 * configurable domain blocklist/allowlist matching, DNS-rebinding SSRF guard,
 * and hidden-DOM prompt-injection stripping (MX-133).
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import { join } from 'node:path';

export type BrowserEnginePreference =
  | 'auto'
  | 'electron'
  | 'chrome'
  | 'edge'
  | 'brave'
  | 'chromium'
  | 'custom';

/** User-configurable browser and web-search safety preferences. */
export interface BrowserSafetySettings {
  engine: BrowserEnginePreference;
  customBinaryPath?: string;
  networkBlocklist: string[];
  networkAllowlist: string[];
  ephemeralSessions: boolean;
  showHeadlessPreview?: boolean;
}

export const DEFAULT_BROWSER_SAFETY_SETTINGS: BrowserSafetySettings = {
  engine: 'auto',
  networkBlocklist: [],
  networkAllowlist: [],
  ephemeralSessions: true,
  showHeadlessPreview: false,
};

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

/** Returns true if an IPv4 or IPv6 literal is loopback, RFC1918 private, link-local, or unspecified. */
export function isPrivateOrReservedIp(ip: string): boolean {
  const addr = String(ip ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!addr) return true;
  if (addr === '0.0.0.0' || addr === '::' || addr === '::1') return true;
  if (addr.startsWith('fc') || addr.startsWith('fd') || addr.startsWith('fe80:')) return true;
  if (addr.startsWith('::ffff:')) return isPrivateOrReservedIp(addr.slice(7));

  const m = addr.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local & cloud metadata (169.254.169.254)
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  return false;
}

/** Normalizes a host, wildcard, or full URL pattern (e.g. `https://www.polygon.com/`) for blocklist/allowlist comparisons. */
export function normalizeDomainRule(raw: string): string {
  let s = String(raw ?? '').trim().toLowerCase();
  if (!s) return '';
  if (s.includes('://')) {
    try {
      s = new URL(s).hostname.toLowerCase();
    } catch {
      s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    }
  }
  s = s.split(/[/?#]/, 1)[0] ?? '';
  if (!s.startsWith('[') && s.includes(':')) s = s.split(':', 1)[0] ?? '';
  return s.replace(/^\[|\]$/g, '').replace(/^\.+/, '').replace(/\.+$/, '');
}

/** Matches `host` against an exact domain, `*.wildcard.domain`, full URL, or literal IP entry. */
export function matchesDomainPattern(host: string, rawPattern: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  const p = normalizeDomainRule(rawPattern);
  if (!h || !p) return false;
  if (p.startsWith('*.')) {
    const suffix = p.slice(2);
    return Boolean(suffix) && (h === suffix || h.endsWith(`.${suffix}`));
  }
  if (h === p || h.endsWith(`.${p}`)) return true;
  // Treat `www.example.com` and `example.com` symmetrically for user-pasted URLs.
  const apexP = p.startsWith('www.') ? p.slice(4) : '';
  return Boolean(apexP) && (h === apexP || h.endsWith(`.${apexP}`));
}

/**
 * Evaluates whether `host` is blocked by user-configured blocklist/allowlist rules.
 * Blocklist always wins; when `allowlist` is non-empty, only matching hosts are allowed.
 */
export function isHostBlockedByPolicy(
  host: string,
  blocklist: readonly string[] = [],
  allowlist: readonly string[] = [],
): { blocked: boolean; reason?: string } {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!normalized) return { blocked: true, reason: 'Empty hostname is blocked.' };

  for (const entry of blocklist) {
    if (entry && matchesDomainPattern(normalized, entry)) {
      return { blocked: true, reason: `Host "${normalized}" matches network blocklist entry "${entry}".` };
    }
  }

  const activeAllow = allowlist.filter((e) => Boolean(e && e.trim()));
  if (activeAllow.length > 0) {
    const ok = activeAllow.some((entry) => matchesDomainPattern(normalized, entry));
    if (!ok) {
      return { blocked: true, reason: `Host "${normalized}" is not in the configured network allowlist.` };
    }
  }

  return { blocked: false };
}

/**
 * DNS-rebinding SSRF guard: resolves `hostname` and throws if any resolved address
 * points to loopback, private, link-local, or cloud-metadata IP space.
 */
export async function assertPublicResolvedDns(
  hostname: string,
  lookupFn?: DnsLookupFn,
): Promise<Array<{ address: string; family: number }>> {
  const cleanHost = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!cleanHost || cleanHost === 'localhost' || cleanHost.endsWith('.local') || cleanHost.endsWith('.internal')) {
    throw new Error(`Blocked local hostname "${hostname}" (DNS SSRF guard).`);
  }
  if (isPrivateOrReservedIp(cleanHost)) {
    throw new Error(`Blocked private/reserved IP "${hostname}" (DNS SSRF guard).`);
  }
  // If already a public IP literal, no DNS lookup needed.
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(cleanHost) || cleanHost.includes(':')) {
    return [{ address: cleanHost, family: cleanHost.includes(':') ? 6 : 4 }];
  }

  const resolve = lookupFn ?? ((h: string) => dnsLookup(h, { all: true }));
  const records = await resolve(cleanHost);
  if (!records || records.length === 0) {
    throw new Error(`DNS lookup returned no addresses for "${hostname}".`);
  }
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new Error(`Blocked DNS-rebinding target "${hostname}" resolving to private IP ${rec.address}.`);
    }
  }
  return records;
}

const HIDDEN_STYLE_RE =
  /<([a-z][a-z0-9-]*)\b[^>]*\bstyle\s*=\s*["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?(?=\s*(?:;|["']|$))|font-size\s*:\s*0(?:px|em|rem|%)?(?=\s*(?:;|["']|$)))[^"']*["'][^>]*>[\s\S]*?<\/\1>/gi;

/**
 * Strips common hidden/invisible DOM elements (`display:none`, `visibility:hidden`,
 * `opacity:0`, `font-size:0`) and HTML comments to reduce hidden-text prompt injection.
 */
export function stripHiddenDomContent(html: string): string {
  let out = String(html ?? '');
  out = out.replace(/<!--[\s\S]*?-->/g, ' ');
  for (let i = 0; i < 3; i += 1) {
    const next = out.replace(HIDDEN_STYLE_RE, ' ');
    if (next === out) break;
    out = next;
  }
  out = out.replace(/<[a-z][a-z0-9-]*\b[^>]*\bhidden(?:\s*=\s*["']?(?:hidden|true|)["']?)?(?=[\s>])[^>]*>[\s\S]*?<\/[a-z][a-z0-9-]*>/gi, ' ');
  return out;
}

const BOILERPLATE_TAG_RE = /<(nav|header|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi;
const MAIN_REGION_RE = /<main\b[^>]*>([\s\S]*?)<\/main>/i;
const ARTICLE_REGION_RE = /<article\b[^>]*>([\s\S]*?)<\/article>/i;
const JS_SHELL_HINT_RE = /<script\b|id\s*=\s*["'](?:root|app|__next|__nuxt)["']|enable\s+javascript|javascript\s+is\s+required/i;

function plainLen(fragment: string): number {
  return fragment.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().length;
}

/** Prefers `<main>`/`<article>` content and strips `<nav>`/`<header>`/`<footer>`/`<aside>` boilerplate. */
export function extractMainContentHtml(html: string): string {
  const cleaned = stripHiddenDomContent(html);
  const mainMatch = MAIN_REGION_RE.exec(cleaned);
  if (mainMatch?.[1] && plainLen(mainMatch[1]) >= 200) return mainMatch[1];
  const articleMatch = ARTICLE_REGION_RE.exec(cleaned);
  if (articleMatch?.[1] && plainLen(articleMatch[1]) >= 200) return articleMatch[1];
  const stripped = cleaned.replace(BOILERPLATE_TAG_RE, ' ');
  return plainLen(stripped) >= 80 ? stripped : cleaned;
}

/** Detects thin JS-rendered SPA shells that need headless Chromium/Electron rendering. */
export function looksLikeJsShellHtml(html: string, extractedText: string): boolean {
  return extractedText.trim().length < 400 && JS_SHELL_HINT_RE.test(String(html ?? ''));
}

/** Maps a Chromium-family binary path to a concise display name (`chrome`, `edge`, `brave`, `chromium`). */
export function detectBrowserLabel(binaryPath: string | null): string | undefined {
  if (!binaryPath) return undefined;
  const low = binaryPath.toLowerCase();
  if (low.includes('msedge') || low.includes('microsoft edge') || low.includes('microsoft-edge')) return 'edge';
  if (low.includes('brave')) return 'brave';
  if (low.includes('chromium')) return 'chromium';
  return 'chrome';
}

/** Builds hardened ephemeral Chromium headless args (cookie/cache wipe, WebRTC/FS disabled, optional proxy). */
export function buildHardenedHeadlessArgs(opts: { userDataDir?: string; proxyUrl?: string } = {}): string[] {
  return [
    '--headless=new', '--incognito', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--deny-permission-prompts', '--disable-notifications', '--disable-extensions',
    '--disable-background-networking', '--disable-sync', '--block-new-web-contents',
    '--disable-webrtc', '--disable-file-system', '--disable-background-timer-throttling',
    '--virtual-time-budget=4000',
    ...(opts.userDataDir ? [`--user-data-dir=${opts.userDataDir}`] : []),
    ...(opts.proxyUrl ? [`--proxy-server=${opts.proxyUrl}`] : []),
  ];
}

/** Builds per-OS Chromium-family browser candidate paths ordered by preference. */
export function getBrowserBinaryCandidates(engine: BrowserSafetySettings['engine'] = 'auto', customBinaryPath?: string): string[] {
  if (engine === 'electron') return [];
  if (engine === 'custom') return customBinaryPath?.trim() ? [customBinaryPath.trim()] : [];
  const win = process.platform === 'win32';
  const mac = process.platform === 'darwin';
  const pf = process.env.ProgramFiles ?? 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
  const la = process.env.LOCALAPPDATA ?? '';
  const byEngine: Record<string, string[]> = {
    chrome: win ? [join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'), join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'), join(la, 'Google', 'Chrome', 'Application', 'chrome.exe')]
      : mac ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'] : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'],
    edge: win ? [join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe')]
      : mac ? ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'] : ['/usr/bin/microsoft-edge'],
    brave: win ? [join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'), join(la, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')]
      : mac ? ['/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'] : ['/usr/bin/brave-browser'],
    chromium: win ? [join(pf, 'Chromium', 'Application', 'chrome.exe'), join(la, 'Chromium', 'Application', 'chrome.exe')]
      : mac ? ['/Applications/Chromium.app/Contents/MacOS/Chromium'] : ['/usr/bin/chromium', '/usr/bin/chromium-browser'],
  };
  const order = engine === 'auto' ? ['chrome', 'edge', 'brave', 'chromium'] : [engine];
  return [process.env.MATRIX_CHROME_PATH, process.env.CHROME_PATH, ...order.flatMap((k) => byEngine[k] ?? [])]
    .filter((p): p is string => Boolean(p && p.trim()));
}
