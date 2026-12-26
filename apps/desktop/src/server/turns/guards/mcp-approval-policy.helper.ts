/**
 * @fileoverview Annotation-aware MCP approval policy evaluation (`ask-all`,
 * `auto-read-only`, `allow-all`) and risk-hint formatting for `ToolApprovalBroker`.
 */
import type { NormalizedToolCall } from '../../../../../../packages/shared-types/src/index.ts';
import type { WorkspaceSettings } from '../../workspace/workspace-settings-store.ts';
import type { McpPinnedToolMeta, McpServerMeta, McpToolRegistryLike } from '../tools/agent-tools-mcp.helper.ts';
import type { ToolCapability } from './tool-approval-broker.ts';

/** Metadata forwarded to `authorizeTool` for MCP approval policy enforcement and UI previews. */
export interface McpToolAuthMeta {
  mcpApprovalRequired?: boolean;
  targetPreview?: string;
  riskHint?: string;
  serverId?: string;
  toolName?: string;
}

/** Resolved MCP server + pinned tool descriptor for `call_mcp_tool` or eager `mcp__*` calls. */
export interface McpCallTarget {
  serverId: string;
  toolName: string;
  server?: McpServerMeta;
  pinnedTool?: McpPinnedToolMeta;
  isMcpToolCall: true;
}

/** Evaluated approval policy outcome for an MCP tool invocation. */
export interface McpApprovalDecision {
  mode: 'deny' | 'allow' | 'ask';
  reason?: string;
  riskHint?: string;
}

type WsOverlay = Pick<Partial<WorkspaceSettings>, 'disabledMcpServers' | 'disabledMcpTools' | 'trustedWorkspaceMcpServers'> | null | undefined;
type AuthorizeFn = (
  capability: ToolCapability,
  call: NormalizedToolCall,
  meta?: McpToolAuthMeta,
) => Promise<{ allowed: boolean; approvedElevation?: boolean; workingDir?: string; extraExternalFolder?: string; reason?: string }>;

/** Formats MCP tool annotations into human-readable risk badges (`[read-only]`, `[destructive]`, `[open-world]`). */
export function formatMcpRiskHint(annotations?: Record<string, unknown> | null): string {
  if (!annotations || typeof annotations !== 'object') return '';
  const tags: string[] = [];
  if (annotations.readOnlyHint === true) tags.push('[read-only]');
  if (annotations.destructiveHint === true) tags.push('[destructive]');
  if (annotations.openWorldHint === true) tags.push('[open-world]');
  return tags.join(' ');
}

/** Formats `serverId::toolName` with an optional annotation risk hint for `ToolApprovalBroker` previews. */
export function formatMcpTargetPreview(target: Pick<McpCallTarget, 'serverId' | 'toolName'>, fallbackName: string, riskHint?: string): string {
  const base = target.serverId && target.toolName ? `${target.serverId}::${target.toolName}` : fallbackName;
  return riskHint ? `${base} ${riskHint}` : base;
}

/** Returns the stable `serverId::toolName` cache key for session `Always Allow` (excluding hash-drift prompts). */
export function getMcpApprovalKey(meta?: McpToolAuthMeta): string | null {
  if (!meta?.mcpApprovalRequired || !meta.serverId || !meta.toolName) return null;
  if (meta.targetPreview?.includes('[HASH DRIFT')) return null;
  return `${meta.serverId}::${meta.toolName}`;
}

/** Resolves server metadata and pinned tool annotations for `call_mcp_tool` and eager `mcp__*` calls. */
export function resolveMcpCallTarget(
  call: NormalizedToolCall,
  mcpRegistry?: McpToolRegistryLike,
  _wsSettings?: WsOverlay,
  eagerMap?: Map<string, { serverId: string; toolName: string }>,
): McpCallTarget | null {
  let serverId = '';
  let toolName = '';
  if (call.name === 'call_mcp_tool') {
    const args = call.arguments ?? {};
    serverId = String(args.serverId ?? '').trim();
    toolName = String(args.toolName ?? '').trim();
  } else if (call.name === 'read_mcp_resource' || call.name === 'get_mcp_prompt') {
    const args = call.arguments ?? {};
    serverId = String(args.serverId ?? '').trim();
    toolName = call.name;
  } else if (call.name.startsWith('mcp__')) {
    const mapped = eagerMap?.get(call.name);
    if (mapped) {
      serverId = mapped.serverId;
      toolName = mapped.toolName;
    }
  } else {
    return null;
  }

  if (!serverId || !mcpRegistry) return { serverId, toolName, isMcpToolCall: true };
  const listed = mcpRegistry.listCatalog().find((s) => s.serverId === serverId);
  const detailed = mcpRegistry.getServer?.(serverId) ?? undefined;
  const server = listed ?? detailed;
  const pinnedList = server?.pinnedTools?.length ? server.pinnedTools : (detailed?.pinnedTools ?? []);
  const manualList = server?.manualTools?.length ? server.manualTools : (detailed?.manualTools ?? []);
  const pinned = pinnedList.find((t) => t.name === toolName);
  const manual = manualList.find((t) => t.name === toolName);
  const pinnedTool = pinned
    ? (pinned.annotations || !manual?.annotations ? pinned : { ...pinned, annotations: manual.annotations })
    : manual;
  return { serverId, toolName, server, pinnedTool, isMcpToolCall: true };
}

/** Evaluates workspace `codeExec` + per-server `approvalPolicy` + tool annotations into `deny` | `allow` | `ask`. */
export function resolveMcpToolApprovalDecision(params: {
  server?: Pick<McpServerMeta, 'serverId' | 'approvalPolicy'> | null;
  pinnedTool?: Pick<McpPinnedToolMeta, 'name' | 'annotations'> | null;
  wsSettings?: Pick<Partial<WorkspaceSettings>, 'permissions'> | null;
}): McpApprovalDecision {
  const riskHint = formatMcpRiskHint(params.pinnedTool?.annotations);
  const codeExecPerm = params.wsSettings?.permissions?.codeExec;
  if (codeExecPerm === 'deny') {
    return { mode: 'deny', reason: 'Permission denied: "codeExec" is disabled in Workspace Settings.', ...(riskHint ? { riskHint } : {}) };
  }
  const policy = params.server?.approvalPolicy ?? 'ask-all';
  if (policy === 'allow-all') return { mode: 'allow', ...(riskHint ? { riskHint } : {}) };
  if (policy === 'auto-read-only') {
    const ann = params.pinnedTool?.annotations;
    if (ann?.readOnlyHint === true && ann?.destructiveHint !== true) {
      return { mode: 'allow', ...(riskHint ? { riskHint } : {}) };
    }
    return {
      mode: 'ask',
      reason: ann?.destructiveHint === true
        ? 'MCP tool is marked destructive and requires interactive approval.'
        : 'MCP tool lacks readOnlyHint=true and requires interactive approval under auto-read-only.',
      ...(riskHint ? { riskHint } : {}),
    };
  }
  return { mode: 'ask', reason: 'MCP server approvalPolicy is set to ask-all.', ...(riskHint ? { riskHint } : {}) };
}

/** Enforces MCP approval policies or standard capability authorization before tool execution. */
export async function authorizeToolWithMcpPolicy(params: {
  mode: 'project' | 'quick_chat';
  call: NormalizedToolCall;
  capability: ToolCapability | null;
  liveWs?: WorkspaceSettings | null;
  mcpRegistry?: McpToolRegistryLike;
  eagerMcpToolMap?: Map<string, { serverId: string; toolName: string }>;
  authorizeTool?: AuthorizeFn;
}): Promise<{ approvedElevation: boolean; authWorkingDir?: string; extraExternalFolder?: string }> {
  const { mode, call, capability: cap, liveWs, mcpRegistry, eagerMcpToolMap, authorizeTool } = params;
  if (!cap) return { approvedElevation: false };
  const mcpTarget = resolveMcpCallTarget(call, mcpRegistry, liveWs, eagerMcpToolMap);
  if (mcpTarget) {
    const decision = resolveMcpToolApprovalDecision({ server: mcpTarget.server, pinnedTool: mcpTarget.pinnedTool, wsSettings: liveWs });
    if (decision.mode === 'deny') throw new Error(decision.reason || 'Permission denied: "codeExec" is disabled in Workspace Settings.');
    const targetPreview = formatMcpTargetPreview(mcpTarget, call.name, decision.riskHint);
    const meta: McpToolAuthMeta = {
      mcpApprovalRequired: decision.mode === 'ask',
      targetPreview,
      ...(decision.riskHint ? { riskHint: decision.riskHint } : {}),
      ...(mcpTarget.serverId ? { serverId: mcpTarget.serverId } : {}),
      ...(mcpTarget.toolName ? { toolName: mcpTarget.toolName } : {}),
    };
    if (mode === 'quick_chat') {
      if (!authorizeTool) throw new Error('Tool denied in Quick Chat mode: explicit user approval is required.');
      const auth = await authorizeTool(cap, call, meta);
      if (!auth.allowed) throw new Error(auth.reason || `Tool "${call.name}" (${cap}) denied in Quick Chat mode.`);
      return { approvedElevation: Boolean(auth.approvedElevation), authWorkingDir: auth.workingDir };
    }
    if (decision.mode === 'allow') return { approvedElevation: false };
    if (!authorizeTool) throw new Error(decision.reason || `MCP tool "${targetPreview}" requires interactive user approval.`);
    const auth = await authorizeTool(cap, call, meta);
    if (!auth.allowed) throw new Error(auth.reason || `Tool "${call.name}" (${cap}) denied by workspace settings.`);
    return { approvedElevation: Boolean(auth.approvedElevation), extraExternalFolder: auth.extraExternalFolder };
  }
  if (mode === 'quick_chat') {
    if (!authorizeTool) throw new Error('Tool denied in Quick Chat mode: explicit user approval is required.');
    const auth = await authorizeTool(cap, call);
    if (!auth.allowed) throw new Error(auth.reason || `Tool "${call.name}" (${cap}) denied in Quick Chat mode.`);
    return { approvedElevation: Boolean(auth.approvedElevation), authWorkingDir: auth.workingDir };
  }
  if (authorizeTool) {
    const auth = await authorizeTool(cap, call);
    if (!auth.allowed) throw new Error(auth.reason || `Tool "${call.name}" (${cap}) denied by workspace settings.`);
    return { approvedElevation: Boolean(auth.approvedElevation), extraExternalFolder: auth.extraExternalFolder };
  }
  if (liveWs?.permissions?.[cap] === 'deny') throw new Error(`Permission denied: "${cap}" is disabled in Workspace Settings.`);
  if (liveWs?.permissions?.[cap] === 'ask') throw new Error(`Permission required: "${cap}" requires interactive approval.`);
  return { approvedElevation: false };
}
