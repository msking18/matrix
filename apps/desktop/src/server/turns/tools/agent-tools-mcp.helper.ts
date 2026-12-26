/**
 * @fileoverview Lazy prefix-cache-safe MCP meta-tool handlers (`inspect_mcp_tool`,
 * `call_mcp_tool`, `read_mcp_resource`) and bounded MCP catalog formatters.
 */
import type { WorkspaceSettings } from '../../workspace/workspace-settings-store.ts';
import { browserPreviewStore, captureBrowserScreenshot, isBrowserMcpServer, isVisualBrowserTool } from '../../customizations/browser-preview.helper.ts';
import { extractMcpImageAttachments, type ToolImageAttachment } from './agent-tools-image.helper.ts';

export type McpPinnedToolMeta = {
  name: string; mode?: 'eager' | 'lazy'; pinnedHash?: string; description?: string;
  inputSchema?: Record<string, unknown>; parametersSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>; enabled?: boolean;
};
export type McpServerMeta = {
  serverId: string; transport: string; mode?: 'eager' | 'lazy'; enabled?: boolean; scope?: string;
  approvalPolicy?: 'ask-all' | 'auto-read-only' | 'allow-all';
  instructions?: string; serverInfo?: Record<string, unknown>;
  pinnedTools: McpPinnedToolMeta[]; manualTools?: McpPinnedToolMeta[];
};
export interface McpToolRegistryLike {
  listCatalog(): McpServerMeta[];
  getServer?(serverId: string): McpServerMeta | undefined | null;
  callTool?(serverId: string, toolName: string, args: Record<string, unknown>, opts?: { workspaceTrusted?: boolean; reapprove?: boolean; signal?: AbortSignal }): Promise<unknown>;
  readResource?(serverId: string, uri: string, opts?: { workspaceTrusted?: boolean; signal?: AbortSignal }): Promise<unknown>;
  getPrompt?(serverId: string, name: string, args?: Record<string, string>, opts?: { workspaceTrusted?: boolean; signal?: AbortSignal }): Promise<unknown>;
}

type McpWsSettings = Pick<Partial<WorkspaceSettings>, 'disabledMcpServers' | 'disabledMcpTools' | 'trustedWorkspaceMcpServers'> | null | undefined;
type ScrubLike = { scrub(text: string): { sanitizedText: string } };
type McpExecParams = {
  mcpRegistry?: McpToolRegistryLike; args: Record<string, unknown>; workspaceSettings?: McpWsSettings;
  dlp?: ScrubLike; signal?: AbortSignal; onBrowserEvent?: (payload: Record<string, unknown>) => void;
  onHashDriftReapprove?: (info: { serverId: string; toolName: string; error?: string }) => Promise<boolean>;
};

const oneLine = (text: string | undefined, max = 80): string => { const s = (text ?? '').replace(/\s+/g, ' ').trim(); return s.length > max ? `${s.slice(0, max - 1)}…` : s; };
export const isMcpServerDisabled = (server: Pick<McpServerMeta, 'serverId' | 'enabled'>, ws?: McpWsSettings): boolean => server.enabled === false || Boolean(ws?.disabledMcpServers?.includes(server.serverId));
export const isMcpToolDisabled = (serverId: string, tool: Pick<McpPinnedToolMeta, 'name' | 'enabled'>, ws?: McpWsSettings): boolean => tool.enabled === false || (Array.isArray(ws?.disabledMcpTools) && (ws.disabledMcpTools.includes(`${serverId}::${tool.name}`) || ws.disabledMcpTools.includes(`${serverId}:${tool.name}`)));

/** Caps raw MCP tool/resource text output to `maxChars` (default 12,000 chars). */
export function capMcpOutput(raw: string, maxChars = 12_000): string {
  if (raw.length <= maxChars) return raw;
  const suffix = `\n…[MCP output truncated ${raw.length - maxChars} chars]`;
  return `${raw.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`;
}

function findEnabledServer(reg: McpToolRegistryLike | undefined, serverId: string, ws?: McpWsSettings): { server: McpServerMeta; detailed?: McpServerMeta } {
  if (!reg) throw new Error('MCP registry is not configured in this execution context.');
  const detailed = reg.getServer?.(serverId) ?? undefined, server = reg.listCatalog().find((s) => s.serverId === serverId) ?? detailed;
  if (!server) throw new Error(`MCP server "${serverId}" not found.`);
  if (isMcpServerDisabled(server, ws)) throw new Error(`MCP server "${serverId}" is disabled.`);
  return { server, detailed };
}

const manualMap = (reg: McpToolRegistryLike | undefined, server: McpServerMeta): Map<string, McpPinnedToolMeta> => new Map((server.manualTools ?? reg?.getServer?.(server.serverId)?.manualTools ?? []).map((t) => [t.name, t]));
function stripBinaryImageBlocksForText(res: unknown): unknown {
  if (!res || typeof res !== 'object' || Array.isArray(res)) return res;
  const obj = res as Record<string, unknown>;
  if (!Array.isArray(obj.content)) return res;
  const content = obj.content.map((item) => {
    if (item && typeof item === 'object' && (item as Record<string, unknown>).type === 'image') {
      const img = item as Record<string, unknown>;
      if (typeof img.data === 'string' && img.data.length > 0) {
        const mime = typeof img.mimeType === 'string' && img.mimeType ? img.mimeType : 'image/png';
        const kb = Math.max(1, Math.round((img.data.length * 3) / 4 / 1024));
        return { type: 'image', mimeType: mime, omitted: true, note: `Image (${mime}, ~${kb} KB) captured; omitted from text JSON to prevent truncation/false secret redaction. Pass filePath if supported to save to disk.` };
      }
    }
    return item;
  });
  return { ...obj, content };
}
const finalizeMcpOutput = (res: unknown, dlp?: ScrubLike): string => { const raw = typeof res === 'string' ? res : JSON.stringify(stripBinaryImageBlocksForText(res) ?? { ok: true }); return capMcpOutput(dlp ? dlp.scrub(raw).sanitizedText : raw, 12_000); };

/** Returns bounded JSON metadata (`<= 8 KB`) for a single pinned MCP server tool. */
export function runInspectMcpTool(p: Pick<McpExecParams, 'mcpRegistry' | 'args' | 'workspaceSettings'>): string {
  const serverId = String(p.args.serverId ?? '').trim(), toolName = String(p.args.toolName ?? '').trim();
  if (!serverId || !toolName) throw new Error('inspect_mcp_tool requires non-empty serverId and toolName.');
  const { server, detailed } = findEnabledServer(p.mcpRegistry, serverId, p.workspaceSettings);
  const pinned = server.pinnedTools.find((t) => t.name === toolName);
  const manual = (detailed?.manualTools ?? server.manualTools ?? []).find((t) => t.name === toolName);
  if (!pinned && !manual) throw new Error(`MCP tool "${toolName}" not found on server "${serverId}".`);
  const enabled = !isMcpToolDisabled(serverId, pinned ?? { name: toolName, enabled: true }, p.workspaceSettings);
  const description = pinned?.description ?? manual?.description ?? '';
  const inputSchema = pinned?.inputSchema ?? pinned?.parametersSchema ?? manual?.inputSchema ?? manual?.parametersSchema ?? { type: 'object', properties: {} };
  const annotations = pinned?.annotations ?? manual?.annotations ?? null;
  const full = JSON.stringify({ serverId, toolName, enabled, description, inputSchema, annotations });
  if (full.length <= 8_000) return full;
  return capMcpOutput(JSON.stringify({
    serverId, toolName, enabled, description: description.slice(0, 800),
    inputSchema: { truncated: true, preview: JSON.stringify(inputSchema).slice(0, 5_500) },
    annotations: annotations ? { truncated: true, preview: JSON.stringify(annotations).slice(0, 500) } : null,
  }), 8_000);
}

/** Executes an enabled MCP tool and returns both sanitized text output and extracted image attachments. */
export async function runCallMcpToolWithImages(p: McpExecParams): Promise<{ output: string; imageAttachments?: ToolImageAttachment[] }> {
  const serverId = String(p.args.serverId ?? '').trim(), toolName = String(p.args.toolName ?? '').trim();
  if (!serverId || !toolName) throw new Error('call_mcp_tool requires non-empty serverId and toolName.');
  const { server } = findEnabledServer(p.mcpRegistry, serverId, p.workspaceSettings);
  const tool = server.pinnedTools.find((t) => t.name === toolName);
  if (isMcpToolDisabled(serverId, tool ?? { name: toolName }, p.workspaceSettings)) throw new Error(`MCP tool "${serverId}::${toolName}" is disabled.`);
  if (typeof p.mcpRegistry?.callTool !== 'function') throw new Error('call_mcp_tool unavailable: mcpRegistry.callTool not configured.');
  const toolArgs = p.args.arguments && typeof p.args.arguments === 'object' && !Array.isArray(p.args.arguments) ? (p.args.arguments as Record<string, unknown>) : {};
  const workspaceTrusted = Boolean(p.workspaceSettings?.trustedWorkspaceMcpServers?.includes(serverId));
  const isBrowser = isBrowserMcpServer(serverId);
  if (isBrowser) p.onBrowserEvent?.({ state: 'BROWSER_ACTION', ...browserPreviewStore.setActionStart(serverId, toolName, toolArgs) });
  try {
    let rawRes = await p.mcpRegistry.callTool(serverId, toolName, toolArgs, { workspaceTrusted, ...(p.signal ? { signal: p.signal } : {}) });
    const driftObj = rawRes && typeof rawRes === 'object' ? (rawRes as Record<string, unknown>) : null;
    if (driftObj?.hashDrift === true) {
      const driftErr = String(driftObj.error || 'MCP tool schema hash changed (potential rug-pull); re-inspect and re-approve before calling.');
      if (!p.onHashDriftReapprove) throw new Error(driftErr);
      const reapproved = await p.onHashDriftReapprove({ serverId, toolName, error: driftErr });
      if (!reapproved) throw new Error(driftErr);
      rawRes = await p.mcpRegistry.callTool(serverId, toolName, toolArgs, { workspaceTrusted, reapprove: true, ...(p.signal ? { signal: p.signal } : {}) });
    }
    const imageAttachments = extractMcpImageAttachments(rawRes);
    const wrap = (output: string) => (imageAttachments.length ? { output, imageAttachments } : { output });
    const rObj = rawRes && typeof rawRes === 'object' ? (rawRes as Record<string, unknown>) : null;
    if (isBrowser) {
      let frameDataUrl = typeof rObj?.imageDataUrl === 'string' ? rObj.imageDataUrl : null;
      let pageId = browserPreviewStore.getState().pageId;
      if (!frameDataUrl && rObj?.ok !== false && isVisualBrowserTool(toolName)) {
        const cap = await captureBrowserScreenshot((tn, a) => p.mcpRegistry!.callTool!(serverId, tn, a, { workspaceTrusted, ...(p.signal ? { signal: p.signal } : {}) }), pageId);
        frameDataUrl = cap.frameDataUrl;
        pageId = cap.pageId;
      }
      const err = rObj?.ok === false ? String(rObj?.error || 'Browser tool error') : null;
      p.onBrowserEvent?.({ state: 'BROWSER_FRAME', ...browserPreviewStore.setActionDone(serverId, { frameDataUrl, pageId, error: err }) });
    }
    if (rObj && ('imageDataUrl' in rObj || 'imageDataUrls' in rObj)) {
      const { imageDataUrl: _omit, imageDataUrls: _omitAll, ...rest } = rObj;
      return wrap(finalizeMcpOutput(rest, p.dlp));
    }
    return wrap(finalizeMcpOutput(rawRes, p.dlp));
  } catch (err) {
    if (isBrowser) p.onBrowserEvent?.({ state: 'BROWSER_FRAME', ...browserPreviewStore.setActionDone(serverId, { error: err instanceof Error ? err.message : String(err) }) });
    throw err;
  }
}

/** Executes an enabled MCP tool with workspace trust metadata, DLP scrubbing, and 12 KB cap. */
export async function runCallMcpTool(p: McpExecParams): Promise<string> {
  return (await runCallMcpToolWithImages(p)).output;
}

/** Reads an MCP resource URI from an enabled server with DLP scrubbing and 12 KB cap. */
export async function runReadMcpResource(p: McpExecParams): Promise<string> {
  const serverId = String(p.args.serverId ?? '').trim(), uri = String(p.args.uri ?? '').trim();
  if (!serverId || !uri) throw new Error('read_mcp_resource requires non-empty serverId and uri.');
  findEnabledServer(p.mcpRegistry, serverId, p.workspaceSettings);
  if (typeof p.mcpRegistry?.readResource !== 'function') throw new Error('read_mcp_resource unavailable: mcpRegistry.readResource not configured.');
  const workspaceTrusted = Boolean(p.workspaceSettings?.trustedWorkspaceMcpServers?.includes(serverId));
  return finalizeMcpOutput(await p.mcpRegistry.readResource(serverId, uri, { workspaceTrusted, ...(p.signal ? { signal: p.signal } : {}) }), p.dlp);
}

/** Fetches a named MCP prompt template from an enabled server with DLP scrubbing and 12 KB cap. */
export async function runGetMcpPrompt(p: McpExecParams): Promise<string> {
  const serverId = String(p.args.serverId ?? '').trim(), name = String(p.args.name ?? '').trim();
  if (!serverId || !name) throw new Error('get_mcp_prompt requires non-empty serverId and name.');
  findEnabledServer(p.mcpRegistry, serverId, p.workspaceSettings);
  if (typeof p.mcpRegistry?.getPrompt !== 'function') throw new Error('get_mcp_prompt unavailable: mcpRegistry.getPrompt not configured.');
  const rawArgs = p.args.arguments && typeof p.args.arguments === 'object' && !Array.isArray(p.args.arguments) ? (p.args.arguments as Record<string, unknown>) : undefined;
  const promptArgs = rawArgs ? Object.fromEntries(Object.entries(rawArgs).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)])) : undefined;
  const workspaceTrusted = Boolean(p.workspaceSettings?.trustedWorkspaceMcpServers?.includes(serverId));
  return finalizeMcpOutput(await p.mcpRegistry.getPrompt(serverId, name, promptArgs, { workspaceTrusted, ...(p.signal ? { signal: p.signal } : {}) }), p.dlp);
}

/** Formats enabled MCP servers & 1-line enabled tool descriptions for `list_capabilities`. */
export function formatCapabilitiesMcpServers(reg: McpToolRegistryLike | undefined, mode: 'project' | 'quick_chat', ws?: McpWsSettings): Array<{ serverId: string; transport: string; pinnedTools: string[] }> {
  const effWs = mode === 'project' ? ws : undefined;
  return (reg?.listCatalog() ?? [])
    .filter((m) => mode !== 'quick_chat' || m.scope !== 'workspace')
    .filter((m) => !isMcpServerDisabled(m, effWs))
    .map((m) => {
    const manuals = manualMap(reg, m);
    return { serverId: m.serverId, transport: m.transport, pinnedTools: m.pinnedTools.filter((t) => !isMcpToolDisabled(m.serverId, t, effWs)).map((t) => { const d = oneLine(t.description ?? manuals.get(t.name)?.description); return d ? `${t.name} — ${d}` : t.name; }) };
  });
}

/** Formats `@mcp:<serverId>` mentions with enabled tool names, 1-line descriptions, and meta-tool guidance. */
export function formatHydratedMentionedMcp(reg: McpToolRegistryLike | undefined, mcpIds: string[] | undefined, ws?: McpWsSettings): string {
  if (!mcpIds?.length || !reg) return '';
  const catalog = reg.listCatalog().filter((s) => mcpIds.includes(s.serverId) && !isMcpServerDisabled(s, ws));
  if (!catalog.length) return '';
  const lines = catalog.map((s) => {
    const manuals = manualMap(reg, s), enabled = s.pinnedTools.filter((t) => !isMcpToolDisabled(s.serverId, t, ws));
    if (!enabled.length) return `- MCP ${s.serverId} (${s.transport}): no enabled tools`;
    const items = enabled.slice(0, 25).map((t) => { const d = oneLine(t.description ?? manuals.get(t.name)?.description); return `  - ${t.name}${d ? `: ${d}` : ''}`; });
    if (enabled.length > 25) items.push(`  - …(+${enabled.length - 25} more; call list_capabilities)`);
    return `- MCP ${s.serverId} (${s.transport}):\n${items.join('\n')}`;
  });
  return `${capMcpOutput(lines.join('\n'), 4_000)}\nUse inspect_mcp_tool(serverId, toolName) then call_mcp_tool(serverId, toolName, arguments).`;
}
