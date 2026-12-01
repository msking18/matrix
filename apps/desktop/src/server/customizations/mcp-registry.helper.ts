/**
 * @fileoverview Shared MCP registry types, builtin server catalog, ADR D12 SHA-256
 * tool pinning, record normalization, workspace overlay, and `.matrix/mcp.json` I/O.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { UniversalMcpHost } from '../../../../../packages/matrix-core/src/index.ts';
import type { McpToolSchemaInput } from '../../ipc/harness-contracts.ts';
import type { ProbedMcpPrompt, ProbedMcpResource, ProbedMcpResourceTemplate, ProbedMcpTool } from './mcp-probe-helper.ts';

export type McpScope = 'builtin' | 'host' | 'global' | 'workspace';
export type McpPinnedToolSummary = {
  name: string; mode: 'eager' | 'lazy'; pinnedHash: string; description?: string;
  inputSchema?: Record<string, unknown>; outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>; enabled?: boolean;
};
export type McpManualToolItem = {
  name: string; description: string; parametersSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>; annotations?: Record<string, unknown>;
};
/** Registered MCP server summary with SHA-256 schema-pinned tool descriptors (zero secrets). */
export interface McpServerCatalogItem {
  serverId: string; transport: 'stdio' | 'sse' | 'streamable-http'; mode: 'eager' | 'lazy';
  toolCount: number; pinnedTools: McpPinnedToolSummary[]; scope?: McpScope; enabled?: boolean;
  builtin?: boolean; command?: string; args?: string[]; envKeys?: string[]; headerKeys?: string[]; url?: string;
  disabledTools?: string[]; resources?: ProbedMcpResource[]; resourceTemplates?: ProbedMcpResourceTemplate[];
  prompts?: ProbedMcpPrompt[]; serverInfo?: Record<string, unknown>; lastProbeError?: string; trusted?: boolean;
  manualTools?: McpManualToolItem[];
  /** Stdio only: false opts out of the persistent session pool (fresh process per call). Default true. */
  persistent?: boolean;
}
/** Detailed MCP registry record preserving scope and non-secret connection metadata. */
export interface McpServerConfigRecord extends McpServerCatalogItem {
  scope: McpScope; enabled: boolean; builtin: boolean; args: string[]; envKeys: string[]; headerKeys: string[];
}
/** Configuration overrides for {@link McpRegistryService}. */
export interface McpRegistryOptions { homeDir?: string; mcpGlobalPath?: string; disableHostDiscovery?: boolean; }
/** Workspace-level overrides applied onto merged MCP catalog items. */
export interface McpWorkspaceOverlay {
  disabledMcpServers?: readonly string[]; disabledMcpTools?: readonly string[]; trustedWorkspaceMcpServers?: readonly string[];
}
export interface StoredMcpEntry {
  transport?: 'stdio' | 'sse' | 'streamable-http'; mode?: 'eager' | 'lazy'; enabled?: boolean;
  command?: string; args?: string[]; envKeys?: string[]; env?: Record<string, string>;
  url?: string; serverUrl?: string; headers?: Record<string, string>;
  disabledTools?: string[]; manualTools?: McpToolSchemaInput[]; pinnedTools?: McpPinnedToolSummary[];
  resources?: ProbedMcpResource[]; resourceTemplates?: ProbedMcpResourceTemplate[];
  prompts?: ProbedMcpPrompt[]; serverInfo?: Record<string, unknown>; lastProbeError?: string; persistent?: boolean;
}
/** Server-side internal MCP record retaining raw `env`/`headers` strictly outside IPC catalogs. */
export interface InternalServerRecord extends McpServerConfigRecord {
  env?: Record<string, string>; headers?: Record<string, string>; manualTools: McpManualToolItem[];
}

export const SERVER_ID_RE = /^[a-zA-Z0-9._/-]{2,80}$/;
const mkTool = (name: string, description: string, props: string[]): McpToolSchemaInput => ({
  name, description, parametersSchema: { type: 'object', properties: Object.fromEntries(props.map((p) => [p, { type: 'string' }])) },
});

export const CORE_MCP_SERVERS: ReadonlyArray<{ serverId: string; transport: 'stdio' | 'sse' | 'streamable-http'; mode: 'eager' | 'lazy'; tools: McpToolSchemaInput[] }> = [
  { serverId: 'agent-memory-mcp', transport: 'stdio', mode: 'eager', tools: [mkTool('check_memory_status', 'Check .ag-memory-mcp status and recent timeline', ['project_path']), mkTool('search_project_memory', 'FTS5 search across project memory nodes', ['project_path', 'query']), mkTool('record_dead_end', 'Record anti-loop dead-end constraint', ['project_path', 'error_pattern'])] },
  { serverId: 'github-mcp-server', transport: 'stdio', mode: 'lazy', tools: [mkTool('get_file_contents', 'Read file or directory contents from GitHub', ['owner', 'repo', 'path']), mkTool('search_code', 'Search code across GitHub repositories', ['q']), mkTool('create_pull_request', 'Open a GitHub pull request', ['owner', 'repo', 'title'])] },
  { serverId: 'supabase_mcp', transport: 'streamable-http', mode: 'lazy', tools: [mkTool('list_tables', 'List Postgres tables in Supabase project', ['project_id']), mkTool('execute_sql', 'Execute SQL statement on Supabase Postgres', ['project_id', 'query']), mkTool('apply_migration', 'Apply DDL migration to Postgres', ['project_id', 'name'])] },
  { serverId: 'chrome-devtools-mcp', transport: 'stdio', mode: 'lazy', tools: [mkTool('navigate_page', 'Navigate browser tab to target URL', ['url']), mkTool('take_snapshot', 'Capture accessibility tree snapshot', []), mkTool('evaluate_script', 'Evaluate JavaScript expression on page', ['function'])] },
  { serverId: 'StitchMCP', transport: 'streamable-http', mode: 'lazy', tools: [mkTool('list_projects', 'List Stitch UI design projects', []), mkTool('generate_screen_from_text', 'Generate UI screen from text prompt', ['projectId', 'prompt']), mkTool('get_screen', 'Fetch Stitch screen metadata and code', ['projectId', 'screenId'])] },
  { serverId: 'sequential-thinking', transport: 'stdio', mode: 'eager', tools: [mkTool('sequentialthinking', 'Run structured multi-step analytical reasoning', ['thought', 'thoughtNumber'])] },
];

export const validateId = (id: string): string => { if (typeof id !== 'string' || !SERVER_ID_RE.test(id)) throw new Error(`Invalid MCP serverId "${String(id)}".`); return id; };
export const assertScope = (s: string): 'workspace' | 'global' => { if (s !== 'workspace' && s !== 'global') throw new Error(`Invalid MCP scope "${String(s)}".`); return s; };
export const cleanStrArr = (arr?: readonly string[]): string[] => Array.isArray(arr) ? Array.from(new Set(arr.filter((v): v is string => typeof v === 'string').map((v) => v.trim()).filter(Boolean))) : [];
export const cleanStrMap = (v: unknown): Record<string, string> | undefined => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out = Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([, val]) => typeof val === 'string')) as Record<string, string>;
  return Object.keys(out).length > 0 ? out : undefined;
};

export const probedToManualTools = (tools: readonly ProbedMcpTool[]): McpManualToolItem[] =>
  tools.map((t) => ({
    name: t.name, description: t.description || t.name, parametersSchema: structuredClone(t.inputSchema),
    ...(t.outputSchema ? { outputSchema: structuredClone(t.outputSchema) } : {}),
    ...(t.annotations ? { annotations: structuredClone(t.annotations) } : {}),
  }));

export const normalizeTools = (tools?: readonly McpToolSchemaInput[]): McpManualToolItem[] =>
  (Array.isArray(tools) ? tools : []).filter((t) => typeof t?.name === 'string' && t.name.trim().length > 0).map((t) => ({
    name: t.name.trim(), description: (t.description ?? '').trim() || t.name.trim(),
    parametersSchema: t.parametersSchema && typeof t.parametersSchema === 'object' && !Array.isArray(t.parametersSchema) ? t.parametersSchema : { type: 'object', properties: {} },
    ...(t.outputSchema && typeof t.outputSchema === 'object' ? { outputSchema: t.outputSchema } : {}),
    ...(t.annotations && typeof t.annotations === 'object' ? { annotations: t.annotations } : {}),
  }));

/** Pins MCP tool definitions via {@link UniversalMcpHost} SHA-256 hashing while preserving full metadata. */
export function pinTools(
  serverId: string, tools: readonly McpToolSchemaInput[], mode: 'eager' | 'lazy',
  transport: 'stdio' | 'sse' | 'streamable-http', disabledTools?: readonly string[],
): McpPinnedToolSummary[] {
  const norm = normalizeTools(tools);
  if (norm.length === 0) return [];
  const byName = new Map(norm.map((t) => [t.name, t])), dis = new Set(disabledTools ?? []), host = new UniversalMcpHost();
  host.registerServerTools(serverId, norm.map((t) => ({ name: t.name, description: t.description, parametersSchema: t.parametersSchema })), mode, transport);
  return host.getExposedToolCatalog().filter((e) => e.serverId === serverId).map((e) => {
    const meta = byName.get(e.name);
    return {
      name: e.name, mode: e.mode, pinnedHash: e.pinnedHash,
      description: meta?.description ?? e.name,
      inputSchema: structuredClone(meta?.parametersSchema ?? { type: 'object', properties: {} }),
      ...(meta?.outputSchema ? { outputSchema: structuredClone(meta.outputSchema) } : {}),
      ...(meta?.annotations ? { annotations: structuredClone(meta.annotations) } : {}),
      enabled: !dis.has(e.name),
    };
  });
}

/** Reads an `.matrix/mcp.json` file, returning an empty map when missing or malformed. */
export function readConfigFile(filePath: string): Record<string, StoredMcpEntry> {
  if (!existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { mcpServers?: unknown; servers?: unknown };
    const map = parsed?.mcpServers ?? parsed?.servers;
    return map && typeof map === 'object' && !Array.isArray(map) ? (map as Record<string, StoredMcpEntry>) : {};
  } catch { return {}; }
}

/** Writes versioned MCP server definitions to disk, creating parent directories if needed. */
export function writeConfigFile(filePath: string, mcpServers: Record<string, StoredMcpEntry>): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify({ version: 1, mcpServers }, null, 2)}\n`, 'utf8');
}

/** Merges a scoped stored entry over an optional base record into a normalized internal server record. */
export function buildRecord(serverId: string, scope: McpScope, e: StoredMcpEntry, base?: InternalServerRecord): InternalServerRecord {
  const rawUrl = e.url !== undefined ? e.url : e.serverUrl;
  const transport = e.transport === 'sse' || e.transport === 'streamable-http' || e.transport === 'stdio' ? e.transport : (rawUrl ? (/\/sse(\?|$)/i.test(rawUrl) ? 'sse' : 'streamable-http') : base?.transport ?? 'stdio');
  const mode = e.mode === 'eager' || e.mode === 'lazy' ? e.mode : (base?.mode ?? 'lazy');
  const disabledTools = e.disabledTools !== undefined ? cleanStrArr(e.disabledTools) : (base?.disabledTools ?? []);
  const manualTools = e.manualTools !== undefined ? normalizeTools(e.manualTools) : (e.pinnedTools === undefined && base ? base.manualTools : []);
  const disSet = new Set(disabledTools);
  const pinnedTools = manualTools.length > 0
    ? pinTools(serverId, manualTools, mode, transport, disabledTools)
    : Array.isArray(e.pinnedTools)
      ? e.pinnedTools.map((t) => ({
          name: String(t.name), mode, pinnedHash: String(t.pinnedHash),
          ...(t.description !== undefined ? { description: String(t.description) } : {}),
          ...(t.inputSchema && typeof t.inputSchema === 'object' ? { inputSchema: structuredClone(t.inputSchema) } : {}),
          ...(t.outputSchema && typeof t.outputSchema === 'object' ? { outputSchema: structuredClone(t.outputSchema) } : {}),
          ...(t.annotations && typeof t.annotations === 'object' ? { annotations: structuredClone(t.annotations) } : {}),
          enabled: t.enabled !== false && !disSet.has(String(t.name)),
        }))
      : (base?.pinnedTools ?? []).map((t) => ({ ...t, mode, enabled: t.enabled !== false && !disSet.has(t.name) }));
  const env = cleanStrMap(e.env) ?? base?.env, headers = cleanStrMap(e.headers) ?? base?.headers;
  const persistent = typeof e.persistent === 'boolean' ? e.persistent : base?.persistent;
  const envKeys = e.envKeys ? cleanStrArr(e.envKeys) : (env ? Object.keys(env) : base?.envKeys ?? []);
  return {
    serverId, scope, enabled: e.enabled !== undefined ? e.enabled !== false : (base?.enabled ?? true),
    builtin: base?.builtin ?? scope === 'builtin', transport, mode,
    command: e.command?.trim() || (e.command === '' ? undefined : base?.command),
    args: e.args !== undefined ? cleanStrArr(e.args) : (base?.args ?? []),
    envKeys, headerKeys: Object.keys(headers ?? {}), ...(env ? { env } : {}), ...(headers ? { headers } : {}),
    ...(persistent !== undefined ? { persistent } : {}),
    url: rawUrl?.trim() || (rawUrl === '' ? undefined : base?.url),
    disabledTools, manualTools, pinnedTools, toolCount: pinnedTools.length,
    resources: e.resources ?? base?.resources, resourceTemplates: e.resourceTemplates ?? base?.resourceTemplates,
    prompts: e.prompts ?? base?.prompts, serverInfo: e.serverInfo ?? base?.serverInfo,
    lastProbeError: e.lastProbeError ?? base?.lastProbeError, trusted: scope !== 'workspace',
  };
}

/** Applies workspace-level disabled server/tool lists and workspace trust flags onto sanitized items. */
export function applyWorkspaceOverlay<T extends McpServerCatalogItem>(items: T[], overlay?: McpWorkspaceOverlay): T[] {
  if (!overlay) return items;
  const disServers = new Set(overlay.disabledMcpServers ?? []), disTools = new Set(overlay.disabledMcpTools ?? []), trusted = new Set(overlay.trustedWorkspaceMcpServers ?? []);
  return items.map((s) => {
    const baseDis = new Set(s.disabledTools ?? []);
    const pinnedTools = s.pinnedTools.map((t) => ({
      ...t, enabled: !(t.enabled === false || baseDis.has(t.name) || disTools.has(`${s.serverId}::${t.name}`) || disTools.has(`${s.serverId}:${t.name}`)),
    }));
    return {
      ...s, enabled: disServers.has(s.serverId) ? false : s.enabled,
      trusted: s.scope === 'workspace' ? (s.trusted === true || trusted.has(s.serverId)) : true,
      disabledTools: [...new Set([...baseDis, ...pinnedTools.filter((t) => t.enabled === false).map((t) => t.name)])],
      pinnedTools,
    };
  });
}
