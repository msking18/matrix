/**
 * @fileoverview Deterministic, prefix-cache-safe prompt formatters that surface
 * available skills and MCP servers to agents so they know when to invoke
 * `load_skill`, eager `mcp__<server>__<tool>` tools, or `inspect_mcp_tool` / `call_mcp_tool`.
 */
import type { CustomizationsScanner } from '../../customizations/customizations-scanner.ts';
import type { WorkspaceSettings } from '../../workspace/workspace-settings-store.ts';
import {
  isMcpServerDisabled,
  isMcpToolDisabled,
  type McpPinnedToolMeta,
  type McpToolRegistryLike,
} from '../tools/agent-tools-mcp.helper.ts';

type CapWsSettings =
  | Pick<Partial<WorkspaceSettings>, 'disabledMcpServers' | 'disabledMcpTools' | 'trustedWorkspaceMcpServers'>
  | null
  | undefined;

const cmpOrd = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const oneLine = (text: string | undefined, max = 140): string => {
  const s = (text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

/**
 * Formats a compact, deterministically sorted index of enabled skills for the system prompt.
 */
export function formatAvailableSkillsIndex(
  scanner: CustomizationsScanner | undefined,
  opts: { mode: 'project' | 'quick_chat'; disabledSkills?: readonly string[]; maxChars?: number },
): string {
  if (!scanner) return '';
  const maxChars = Math.max(0, opts.maxChars ?? 2400);
  if (maxChars === 0) return '';
  const disabled = new Set(opts.disabledSkills ?? []);
  const skills = scanner.scanSkills()
    .filter((s) => s.enabled !== false && !disabled.has(`${s.source}:${s.name}`))
    .filter((s) => opts.mode !== 'quick_chat' || s.source !== 'workspace')
    .sort((a, b) => cmpOrd(a.name, b.name) || cmpOrd(a.source, b.source));
  if (skills.length === 0) return '';

  const header = 'Available Skills (if a skill matches the current task, call load_skill(name) before proceeding and follow its instructions):';
  const lines: string[] = [header];
  let total = header.length;

  for (let i = 0; i < skills.length; i += 1) {
    const s = skills[i]!;
    const desc = oneLine(s.description, 140);
    const line = desc ? `- ${s.name} (${s.source}): ${desc}` : `- ${s.name} (${s.source})`;
    const remaining = skills.length - i;
    const moreLine = `- … (+${remaining} more; call list_capabilities(query) to search)`;
    if (total + 1 + line.length > maxChars) {
      if (lines.length > 1 && total + 1 + moreLine.length <= maxChars) lines.push(moreLine);
      else if (lines.length > 1) lines.push(`- … (+${remaining} more)`);
      break;
    }
    if (i < skills.length - 1 && total + 1 + line.length + 1 + moreLine.length > maxChars && lines.length > 1) {
      lines.push(moreLine);
      break;
    }
    lines.push(line);
    total += 1 + line.length;
  }

  return lines.length > 1 ? lines.join('\n') : '';
}

/**
 * Formats a compact, deterministically sorted index of enabled MCP servers and their tools
 * for the system prompt.
 */
export function formatAvailableMcpIndex(
  mcpRegistry: McpToolRegistryLike | undefined,
  opts: { mode: 'project' | 'quick_chat'; workspaceSettings?: CapWsSettings; maxChars?: number },
): string {
  if (!mcpRegistry) return '';
  const maxChars = Math.max(0, opts.maxChars ?? 1600);
  if (maxChars === 0) return '';
  const servers = [...(mcpRegistry.listCatalog() ?? [])]
    .filter((s) => !isMcpServerDisabled(s, opts.workspaceSettings))
    .filter((s) => opts.mode !== 'quick_chat' || s.scope !== 'workspace')
    .sort((a, b) => cmpOrd(a.serverId, b.serverId));
  if (servers.length === 0) return '';

  const header = 'Available MCP Servers (invoke eager mcp__<server>__<tool> tools directly, or use inspect_mcp_tool + call_mcp_tool for lazy servers when appropriate):';
  const lines: string[] = [header];
  let total = header.length;

  for (let i = 0; i < servers.length; i += 1) {
    const s = servers[i]!;
    const detailed = mcpRegistry.getServer?.(s.serverId);
    const source: McpPinnedToolMeta[] = s.pinnedTools?.length
      ? s.pinnedTools
      : (detailed?.pinnedTools?.length ? detailed.pinnedTools : (s.manualTools ?? detailed?.manualTools ?? []));
    const enabledTools = source
      .filter((t) => !isMcpToolDisabled(s.serverId, t, opts.workspaceSettings))
      .sort((a, b) => cmpOrd(a.name, b.name));
    const isEager = s.mode === 'eager' || enabledTools.some((t) => (t.mode ?? s.mode) === 'eager');
    const modeLabel = isEager ? 'eager' : 'lazy';
    const shown = enabledTools.slice(0, 12).map((t) => t.name);
    const extra = enabledTools.length - shown.length;
    const toolsText = shown.length > 0
      ? `${shown.join(', ')}${extra > 0 ? `, +${extra} more` : ''}`
      : '(no tools pinned; call list_capabilities)';
    const line = `- ${s.serverId} (${modeLabel}): ${toolsText}`;
    if (total + 1 + line.length > maxChars) {
      const remaining = servers.length - i;
      if (lines.length > 1) lines.push(`- … (+${remaining} more MCP server(s); call list_capabilities)`);
      break;
    }
    lines.push(line);
    total += 1 + line.length;
  }

  return lines.length > 1 ? lines.join('\n') : '';
}
