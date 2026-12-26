/**
 * @fileoverview Deterministic session-locked `eager` MCP tool definition builder
 * and compact `<turn_context>` MCP server instructions formatter.
 */
import type { NormalizedToolDefinition } from '../../../../../../packages/shared-types/src/index.ts';
import type { WorkspaceSettings } from '../../workspace/workspace-settings-store.ts';
import {
  isMcpServerDisabled,
  isMcpToolDisabled,
  type McpPinnedToolMeta,
  type McpServerMeta,
  type McpToolRegistryLike,
} from '../tools/agent-tools-mcp.helper.ts';

export type EagerMcpToolTarget = { serverId: string; toolName: string };
export interface SessionEagerMcpTools {
  tools: NormalizedToolDefinition[];
  nameMap: Map<string, EagerMcpToolTarget>;
}

type EagerWsSettings =
  | Pick<Partial<WorkspaceSettings>, 'disabledMcpServers' | 'disabledMcpTools' | 'trustedWorkspaceMcpServers'>
  | null
  | undefined;

const MAX_TOOL_NAME_LEN = 64;
const cmpOrd = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function sanitizeSlug(raw: string, fallback: string): string {
  const s = raw.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  return s || fallback;
}

function makeUniqueToolName(serverId: string, toolName: string, used: Set<string>): string {
  const base = `mcp__${sanitizeSlug(serverId, 'mcp')}__${sanitizeSlug(toolName, 'tool')}`.slice(0, MAX_TOOL_NAME_LEN);
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  for (let i = 2; ; i += 1) {
    const suffix = `_${i}`;
    const candidate = `${base.slice(0, MAX_TOOL_NAME_LEN - suffix.length)}${suffix}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
}

function normalizeSchema(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    return obj.type ? structuredClone(obj) : { type: 'object', ...structuredClone(obj) };
  }
  return { type: 'object', properties: {} };
}

function resolveEagerCandidates(server: McpServerMeta, reg: McpToolRegistryLike, ws?: EagerWsSettings): McpPinnedToolMeta[] {
  const detailed = reg.getServer?.(server.serverId);
  const manualByName = new Map((server.manualTools ?? detailed?.manualTools ?? []).map((t) => [t.name, t]));
  const pinned = (server.pinnedTools?.length ? server.pinnedTools : (detailed?.pinnedTools ?? []));
  const source: McpPinnedToolMeta[] = pinned.length
    ? pinned
    : [...manualByName.values()].map((m) => ({ ...m, mode: server.mode }));
  return source
    .filter((t) => (t.mode ?? server.mode) === 'eager' && !isMcpToolDisabled(server.serverId, t, ws))
    .map((t) => {
      const m = manualByName.get(t.name);
      return {
        ...t,
        description: t.description ?? m?.description ?? t.name,
        inputSchema: t.inputSchema ?? t.parametersSchema ?? m?.inputSchema ?? m?.parametersSchema,
      };
    })
    .sort((a, b) => cmpOrd(a.name, b.name));
}

/**
 * Builds deterministically sorted `mcp__<server>__<tool>` definitions and a reverse
 * target map for all enabled `mode: 'eager'` MCP tools in the current session.
 */
export function buildSessionEagerMcpTools(
  mcpRegistry?: McpToolRegistryLike,
  wsSettings?: EagerWsSettings,
): SessionEagerMcpTools {
  const tools: NormalizedToolDefinition[] = [];
  const nameMap = new Map<string, EagerMcpToolTarget>();
  if (!mcpRegistry) return { tools, nameMap };

  const usedNames = new Set<string>();
  const servers = [...(mcpRegistry.listCatalog() ?? [])]
    .filter((s) => !isMcpServerDisabled(s, wsSettings))
    .sort((a, b) => cmpOrd(a.serverId, b.serverId));

  for (const server of servers) {
    for (const tool of resolveEagerCandidates(server, mcpRegistry, wsSettings)) {
      const uniqueName = makeUniqueToolName(server.serverId, tool.name, usedNames);
      const desc = (tool.description ?? tool.name).trim() || tool.name;
      nameMap.set(uniqueName, { serverId: server.serverId, toolName: tool.name });
      tools.push({
        name: uniqueName,
        description: `[MCP:${server.serverId}] ${desc}`,
        parametersSchema: normalizeSchema(tool.inputSchema ?? tool.parametersSchema),
      });
    }
  }
  return { tools, nameMap };
}

function readServerInstructions(server: McpServerMeta, reg: McpToolRegistryLike): string {
  const detailed = reg.getServer?.(server.serverId);
  const raw = server.instructions
    ?? detailed?.instructions
    ?? (typeof server.serverInfo?.instructions === 'string' ? server.serverInfo.instructions : undefined)
    ?? (typeof detailed?.serverInfo?.instructions === 'string' ? detailed.serverInfo.instructions : undefined);
  return typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
}

/**
 * Formats compact active MCP server `instructions` for `<turn_context>` injection
 * (covering enabled `eager` servers and explicitly mentioned `@mcp:` servers).
 */
export function formatActiveMcpInstructions(
  mcpRegistry?: McpToolRegistryLike,
  wsSettings?: EagerWsSettings,
  mentionedServerIds?: readonly string[],
  maxChars = 2000,
): string {
  if (!mcpRegistry || maxChars <= 0) return '';
  const mentioned = new Set((mentionedServerIds ?? []).map((id) => id.trim()).filter(Boolean));
  const servers = [...(mcpRegistry.listCatalog() ?? [])]
    .filter((s) => !isMcpServerDisabled(s, wsSettings))
    .filter((s) => {
      if (mentioned.has(s.serverId) || s.mode === 'eager') return true;
      return (s.pinnedTools ?? []).some((t) => t.mode === 'eager' && !isMcpToolDisabled(s.serverId, t, wsSettings));
    })
    .sort((a, b) => cmpOrd(a.serverId, b.serverId));

  const lines: string[] = [];
  let total = 0;
  for (const s of servers) {
    const instr = readServerInstructions(s, mcpRegistry);
    if (!instr) continue;
    const prefix = `- ${s.serverId}: `;
    const sep = lines.length > 0 ? 1 : 0;
    const remaining = maxChars - total - sep;
    if (remaining <= prefix.length + 12) break;
    const body = instr.length + prefix.length > remaining
      ? `${instr.slice(0, Math.max(0, remaining - prefix.length - 1))}…`
      : instr;
    const line = `${prefix}${body}`;
    lines.push(line);
    total += sep + line.length;
  }
  return lines.join('\n');
}
