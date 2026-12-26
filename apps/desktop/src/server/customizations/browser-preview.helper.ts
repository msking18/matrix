/** @fileoverview Headless browser MCP session helper and live preview state store. */

export interface BrowserPreviewState {
  active: boolean;
  status: 'idle' | 'running' | 'error';
  headless: boolean;
  serverId: string | null;
  pageId: number | null;
  currentTool: string | null;
  currentUrl: string | null;
  lastFrameDataUrl: string | null;
  lastUpdatedAt: number | null;
  error: string | null;
  viewportWidth: number;
  viewportHeight: number;
  deviceScaleFactor: number;
  viewportPreset: string;
}

const BROWSER_SERVER_RE = /chrome-devtools|playwright|puppeteer/i;
const VISUAL_TOOLS = new Set([
  'navigate_page', 'new_page', 'select_page', 'close_page', 'click', 'fill', 'fill_form',
  'type_text', 'press_key', 'hover', 'drag', 'wait_for', 'evaluate_script', 'resize_page', 'take_screenshot',
]);

/** Returns whether an MCP server config targets a browser automation server (e.g. `chrome-devtools-mcp`). */
export function isBrowserMcpServer(serverId: string, command?: string, args?: string[]): boolean {
  if (BROWSER_SERVER_RE.test(serverId)) return true;
  if (command && BROWSER_SERVER_RE.test(command)) return true;
  return Array.isArray(args) && args.some((a) => BROWSER_SERVER_RE.test(String(a)));
}

/** Returns whether an MCP tool name mutates or inspects browser page visuals. */
export const isVisualBrowserTool = (toolName: string): boolean => VISUAL_TOOLS.has(toolName.trim());

/** Injects `--headless=true` (or strips `--headless*`) for browser MCP stdio args based on `headless`. */
export function applyHeadlessBrowserArgs(
  rec: { serverId: string; command?: string; args?: string[] },
  headless: boolean,
): string[] | undefined {
  if (!isBrowserMcpServer(rec.serverId, rec.command, rec.args)) return rec.args;
  const base = Array.isArray(rec.args) ? [...rec.args] : [];
  if (base.some((a) => /^--(?:browserUrl|wsEndpoint)/i.test(a))) return base;
  const filtered = base.filter((a) => !/^--headless(?:=|$)/i.test(a));
  return headless ? [...filtered, '--headless=true'] : filtered;
}

/** Extracts up to `maxImages` base64 image blocks from an MCP `tools/call` `content` payload as `data:` URLs. */
export function extractAllBrowserImageFrames(rawContent: unknown, maxImages = 2): string[] {
  const items = Array.isArray(rawContent) ? rawContent : [rawContent];
  const out: string[] = [];
  for (const item of items) {
    if (out.length >= maxImages || !item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (obj.type === 'image' && typeof obj.data === 'string' && obj.data.length > 0) {
      const mime = typeof obj.mimeType === 'string' && obj.mimeType.startsWith('image/') ? obj.mimeType : 'image/png';
      out.push(`data:${mime};base64,${obj.data}`);
      continue;
    }
    if (obj.type === 'resource' && obj.resource && typeof obj.resource === 'object') {
      const res = obj.resource as Record<string, unknown>;
      if (typeof res.blob === 'string' && res.blob.length > 0 && typeof res.mimeType === 'string' && res.mimeType.startsWith('image/')) {
        out.push(`data:${res.mimeType};base64,${res.blob}`);
      }
    }
  }
  return out;
}

/** Extracts the first base64 image block from an MCP `tools/call` `content` payload as a `data:` URL. */
export function extractBrowserImageFrame(rawContent: unknown): string | null {
  return extractAllBrowserImageFrames(rawContent, 1)[0] ?? null;
}

class BrowserPreviewStore {
  private state: BrowserPreviewState = {
    active: false, status: 'idle', headless: true, serverId: null, pageId: null,
    currentTool: null, currentUrl: null, lastFrameDataUrl: null, lastUpdatedAt: null, error: null,
    viewportWidth: 1440, viewportHeight: 900, deviceScaleFactor: 2, viewportPreset: 'desktop',
  };

  getState(): BrowserPreviewState { return { ...this.state }; }

  setViewport(vp: { width: number; height: number; deviceScaleFactor: number; preset?: string }): BrowserPreviewState {
    this.state = {
      ...this.state,
      viewportWidth: vp.width,
      viewportHeight: vp.height,
      deviceScaleFactor: vp.deviceScaleFactor,
      viewportPreset: vp.preset ?? 'custom',
    };
    return this.getState();
  }

  setHeadless(headless: boolean): BrowserPreviewState {
    this.state = { ...this.state, headless: Boolean(headless) };
    return this.getState();
  }

  setActionStart(serverId: string, toolName: string, args?: Record<string, unknown>): BrowserPreviewState {
    const urlArg = typeof args?.url === 'string' && /^https?:\/\//i.test(args.url.trim()) ? args.url.trim() : null;
    const pid = typeof args?.pageId === 'number' && Number.isFinite(args.pageId) ? args.pageId : null;
    this.state = {
      ...this.state,
      active: true, status: 'running', serverId, currentTool: toolName, error: null,
      ...(pid !== null ? { pageId: pid } : {}),
      ...(urlArg ? { currentUrl: urlArg } : {}),
    };
    return this.getState();
  }

  setActionDone(
    serverId: string,
    opts?: { frameDataUrl?: string | null; url?: string | null; pageId?: number | null; error?: string | null },
  ): BrowserPreviewState {
    this.state = {
      ...this.state,
      active: true,
      serverId,
      currentTool: null,
      status: opts?.error ? 'error' : 'idle',
      error: opts?.error ?? null,
      lastUpdatedAt: Date.now(),
      ...(opts?.pageId !== undefined && opts?.pageId !== null ? { pageId: opts.pageId } : {}),
      ...(opts?.frameDataUrl ? { lastFrameDataUrl: opts.frameDataUrl } : {}),
      ...(opts?.url ? { currentUrl: opts.url } : {}),
    };
    return this.getState();
  }
}

/** Parses the selected (or first) pageId from `list_pages` or tool text output. */
export function parseSelectedPageId(text: string): number | null {
  const sel = text.match(/^\s*(\d+)\s*:.*\[selected\]/m) || text.match(/^\s*(\d+)\s*:\s*https?:\/\//m);
  return sel ? Number(sel[1]) : null;
}

/** Captures a screenshot from a browser MCP server, supplying `pageId` (with `list_pages` discovery & fallback). */
export async function captureBrowserScreenshot(
  callTool: (toolName: string, args: Record<string, unknown>) => Promise<unknown>,
  hintPageId?: number | null,
): Promise<{ frameDataUrl: string | null; pageId: number | null }> {
  const tryShot = async (args: Record<string, unknown>): Promise<string | null> => {
    try {
      const res = await callTool('take_screenshot', args);
      const rObj = res && typeof res === 'object' ? (res as Record<string, unknown>) : null;
      if (rObj?.ok !== false && typeof rObj?.imageDataUrl === 'string') return rObj.imageDataUrl;
    } catch { /* try next fallback */ }
    return null;
  };
  let pid = hintPageId ?? 1;
  let frame = await tryShot({ pageId: pid, format: 'jpeg', quality: 88 });
  if (frame) return { frameDataUrl: frame, pageId: pid };
  try {
    const pages = await callTool('list_pages', {});
    const pText = pages && typeof pages === 'object' ? String((pages as Record<string, unknown>).text || '') : '';
    const discovered = parseSelectedPageId(pText);
    if (discovered !== null && discovered !== pid) {
      pid = discovered;
      frame = await tryShot({ pageId: pid, format: 'jpeg', quality: 88 });
      if (frame) return { frameDataUrl: frame, pageId: pid };
    }
  } catch { /* ignore list_pages errors */ }
  frame = (await tryShot({ pageId: pid })) ?? (await tryShot({ format: 'jpeg', quality: 88 })) ?? (await tryShot({}));
  return { frameDataUrl: frame, pageId: pid };
}

/** Process-wide live browser preview state store shared by MCP execution and IPC handlers. */
export const browserPreviewStore = new BrowserPreviewStore();
