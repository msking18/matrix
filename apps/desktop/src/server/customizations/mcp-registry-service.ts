/**
 * @fileoverview Workspace, global, host, and builtin MCP registry CRUD, SHA-256 tool pinning,
 * live paginated inspection, per-tool toggles, and DLP-scrubbed tool/resource/prompt execution.
 */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { McpProbeToolsResult, McpServerUpsertInput } from '../../ipc/harness-contracts.ts';
import { discoverHostMcpServers } from './mcp-host-discovery.helper.ts';
import {
  executeCallTool, executeGetPrompt, executeReadResource, executeServerInspect, isWorkspaceMcpTrusted,
  type McpCallToolResult, type McpExecOptions, type McpGetPromptResult, type McpReadResourceResult, type McpTrustOptions,
} from './mcp-execution.helper.ts';
import { McpSessionPool } from './mcp-session-pool.helper.ts';
import {
  applyWorkspaceOverlay, assertScope, buildRecord, cleanStrArr, cleanStrMap, CORE_MCP_SERVERS,
  normalizeTools, pinTools, probedToManualTools, readConfigFile, SERVER_ID_RE, validateId, writeConfigFile,
  type InternalServerRecord, type McpManualToolItem, type McpPinnedToolSummary, type McpRegistryOptions,
  type McpScope, type McpServerCatalogItem, type McpServerConfigRecord, type McpWorkspaceOverlay, type StoredMcpEntry,
} from './mcp-registry.helper.ts';

export {
  CORE_MCP_SERVERS,
  type McpCallToolResult, type McpExecOptions, type McpGetPromptResult, type McpManualToolItem,
  type McpPinnedToolSummary, type McpReadResourceResult, type McpRegistryOptions,
  type McpScope, type McpServerCatalogItem, type McpServerConfigRecord, type McpWorkspaceOverlay,
};

const stripSecrets = ({ env: _e, headers: _h, ...rec }: InternalServerRecord): McpServerConfigRecord => ({
  ...rec, args: [...rec.args], envKeys: [...rec.envKeys], headerKeys: [...rec.headerKeys],
  disabledTools: [...(rec.disabledTools ?? [])],
  manualTools: rec.manualTools.map((m) => structuredClone(m)), pinnedTools: rec.pinnedTools.map((t) => structuredClone(t)),
  ...(rec.resources ? { resources: structuredClone(rec.resources) } : {}),
  ...(rec.resourceTemplates ? { resourceTemplates: structuredClone(rec.resourceTemplates) } : {}),
  ...(rec.prompts ? { prompts: structuredClone(rec.prompts) } : {}),
  ...(rec.serverInfo ? { serverInfo: structuredClone(rec.serverInfo) } : {}),
});

/** Manages builtin, host, global, and workspace MCP servers with SHA-256 pins and safe execution. */
export class McpRegistryService {
  private workspaceDir: string;
  private readonly homeDir: string;
  private readonly globalConfigPath: string;
  private readonly disableHostDiscovery: boolean;
  private readonly liveCache = new Map<string, Partial<StoredMcpEntry>>();
  private readonly pool = new McpSessionPool();

  constructor(workspaceDir: string, options?: McpRegistryOptions) {
    this.workspaceDir = workspaceDir?.trim() ? resolve(workspaceDir) : '';
    this.homeDir = options?.homeDir?.trim() || homedir();
    this.globalConfigPath = resolve(options?.mcpGlobalPath?.trim() || process.env.MATRIX_MCP_GLOBAL_PATH?.trim() || join(this.homeDir, '.matrix', 'mcp.json'));
    this.disableHostDiscovery = Boolean(options?.disableHostDiscovery);
  }

  /** Switches active workspace directory when the control plane changes project. */
  setWorkspaceDir(dir: string): void { this.workspaceDir = dir?.trim() ? resolve(dir) : ''; this.liveCache.clear(); this.pool.closeAll(); }

  private scopePath(scope: 'workspace' | 'global'): string {
    if (scope === 'workspace' && !this.workspaceDir) throw new Error('No active project workspace is open');
    return scope === 'global' ? this.globalConfigPath : join(this.workspaceDir, '.matrix', 'mcp.json');
  }

  private loadMerged(): Map<string, InternalServerRecord> {
    const map = new Map<string, InternalServerRecord>();
    for (const c of CORE_MCP_SERVERS) map.set(c.serverId, buildRecord(c.serverId, 'builtin', { transport: c.transport, mode: c.mode, manualTools: c.tools }));
    if (!this.disableHostDiscovery) {
      for (const h of discoverHostMcpServers({ homeDir: this.homeDir })) {
        if (!SERVER_ID_RE.test(h.serverId)) continue;
        map.set(h.serverId, buildRecord(h.serverId, 'host', {
          transport: h.transport, enabled: h.disabled ? false : undefined, command: h.command, args: h.args, env: h.env, envKeys: h.envKeys,
          url: h.url, headers: h.headers, ...(h.tools.length > 0 ? { manualTools: probedToManualTools(h.tools) } : {}),
        }, map.get(h.serverId)));
      }
    }
    const scopes: Array<readonly ['global' | 'workspace', string]> = this.workspaceDir ? [['global', this.globalConfigPath], ['workspace', this.scopePath('workspace')]] : [['global', this.globalConfigPath]];
    for (const [scope, filePath] of scopes) {
      for (const [id, entry] of Object.entries(readConfigFile(filePath))) {
        if (SERVER_ID_RE.test(id) && entry && typeof entry === 'object') map.set(id, buildRecord(id, scope, entry, map.get(id)));
      }
    }
    for (const [id, cached] of this.liveCache) { const base = map.get(id); if (base) map.set(id, buildRecord(id, base.scope, cached, base)); }
    return map;
  }

  /** Returns detailed MCP records with plaintext `env` and `headers` stripped (`envKeys`/`headerKeys` only). */
  listDetailed(overlay?: McpWorkspaceOverlay): McpServerConfigRecord[] {
    return applyWorkspaceOverlay([...this.loadMerged().values()].sort((a, b) => a.serverId.localeCompare(b.serverId)).map(stripSecrets), overlay);
  }
  /** Returns sanitized MCP catalog items compatible with `customizations:getCatalog`. */
  listCatalog(overlay?: McpWorkspaceOverlay): McpServerCatalogItem[] { return this.listDetailed(overlay); }
  /** Returns a single sanitized MCP catalog item by `serverId`, or `undefined`. */
  getServer(serverId: string, overlay?: McpWorkspaceOverlay): McpServerCatalogItem | undefined { return this.listCatalog(overlay).find((s) => s.serverId === serverId); }

  /** Creates or updates an MCP server definition in workspace or global `mcp.json`. */
  upsertServer(input: McpServerUpsertInput): McpServerCatalogItem {
    const serverId = validateId(input?.serverId), scope = assertScope(input?.scope);
    if (!['stdio', 'sse', 'streamable-http'].includes(input.transport)) throw new Error(`Invalid MCP transport "${String(input.transport)}".`);
    if (input.mode !== 'eager' && input.mode !== 'lazy') throw new Error(`Invalid MCP mode "${String(input.mode)}".`);
    const filePath = this.scopePath(scope), entries = readConfigFile(filePath), prev = entries[serverId] ?? {};
    const manualTools = input.manualTools !== undefined ? normalizeTools(input.manualTools) : (prev.manualTools ? normalizeTools(prev.manualTools) : this.loadMerged().get(serverId)?.manualTools ?? []);
    const disabledTools = input.disabledTools !== undefined ? cleanStrArr(input.disabledTools) : cleanStrArr(prev.disabledTools);
    const env = input.env !== undefined ? cleanStrMap(input.env) : prev.env, headers = input.headers !== undefined ? cleanStrMap(input.headers) : prev.headers;
    const envKeys = input.envKeys !== undefined ? cleanStrArr(input.envKeys) : (env ? Object.keys(env) : prev.envKeys);
    entries[serverId] = {
      ...prev, transport: input.transport, mode: input.mode, enabled: input.enabled ?? prev.enabled ?? true,
      ...(input.command !== undefined ? { command: input.command.trim() || undefined } : {}),
      ...(input.args !== undefined ? { args: cleanStrArr(input.args) } : {}),
      ...(envKeys ? { envKeys } : {}), ...(env ? { env } : {}),
      ...(input.url !== undefined ? { url: input.url.trim() || undefined } : {}),
      ...(headers ? { headers } : {}), disabledTools, manualTools,
      ...(typeof (input as { persistent?: unknown }).persistent === 'boolean' ? { persistent: (input as { persistent?: boolean }).persistent } : {}),
      pinnedTools: pinTools(serverId, manualTools, input.mode, input.transport, disabledTools),
    };
    writeConfigFile(filePath, entries);
    this.liveCache.delete(serverId); this.pool.closeServer(serverId);
    return this.getServer(serverId)!;
  }

  /** Deletes a user-defined or overridden MCP server from workspace or global `mcp.json`. */
  deleteServer(input: { serverId: string; scope: 'workspace' | 'global' }): { deleted: boolean; serverId: string } {
    const serverId = validateId(input?.serverId), filePath = this.scopePath(assertScope(input?.scope)), entries = readConfigFile(filePath);
    if (!Object.prototype.hasOwnProperty.call(entries, serverId)) return { deleted: false, serverId };
    delete entries[serverId]; writeConfigFile(filePath, entries); this.liveCache.delete(serverId); this.pool.closeServer(serverId);
    return { deleted: true, serverId };
  }

  /** Enables or disables a single MCP tool in `mcp.json` (when global/workspace) or in-memory cache. */
  setToolEnabled(serverId: string, toolName: string, enabled: boolean, scope?: 'global' | 'workspace'): McpServerCatalogItem {
    const id = validateId(serverId), tool = toolName?.trim();
    if (!tool) throw new Error('toolName is required.');
    const rec = this.loadMerged().get(id);
    if (!rec) throw new Error(`Unknown MCP server "${id}".`);
    const nextDisabled = new Set(rec.disabledTools ?? []);
    if (enabled) nextDisabled.delete(tool); else nextDisabled.add(tool);
    const disabledTools = [...nextDisabled];
    const targetScope = scope ?? (rec.scope === 'workspace' || rec.scope === 'global' ? rec.scope : undefined);
    if (targetScope && (targetScope === 'global' || this.workspaceDir)) {
      const filePath = this.scopePath(targetScope), entries = readConfigFile(filePath);
      if (entries[id] || scope) { entries[id] = { ...(entries[id] ?? { transport: rec.transport, mode: rec.mode }), disabledTools }; writeConfigFile(filePath, entries); }
    }
    this.liveCache.set(id, { ...(this.liveCache.get(id) ?? {}), disabledTools });
    return this.getServer(id)!;
  }

  /** Runs paginated live inspection, caches tools/resources/prompts/serverInfo, and persists global/workspace pins. */
  async inspectServer(
    serverId: string, opts?: { timeoutMs?: number; workspaceOverlay?: McpWorkspaceOverlay } & McpTrustOptions,
  ): Promise<McpServerCatalogItem & { source: 'live' | 'fallback'; error?: string }> {
    const id = validateId(serverId), rec = this.loadMerged().get(id);
    if (!rec) throw new Error(`Unknown MCP server "${id}".`);
    const overlay: McpWorkspaceOverlay | undefined = opts?.trustWorkspaceServer
      ? { ...opts.workspaceOverlay, trustedWorkspaceMcpServers: [...new Set([...(opts.workspaceOverlay?.trustedWorkspaceMcpServers ?? []), id])] }
      : opts?.workspaceOverlay;
    try {
      const live = await executeServerInspect(rec, { ...opts, cwd: this.workspaceDir || undefined, pool: this.pool });
      const manualTools = probedToManualTools(live.tools);
      const patch: Partial<StoredMcpEntry> = {
        manualTools, pinnedTools: pinTools(id, manualTools, rec.mode, rec.transport, rec.disabledTools),
        resources: live.resources, resourceTemplates: live.resourceTemplates, prompts: live.prompts,
        ...(live.serverInfo ? { serverInfo: live.serverInfo } : {}), lastProbeError: undefined,
      };
      this.liveCache.set(id, { ...(this.liveCache.get(id) ?? {}), ...patch });
      if (rec.scope === 'workspace' || rec.scope === 'global') {
        const filePath = this.scopePath(rec.scope), entries = readConfigFile(filePath);
        if (entries[id]) { entries[id] = { ...entries[id], ...patch }; writeConfigFile(filePath, entries); }
      }
      return { ...this.getServer(id, overlay)!, source: 'live' };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.liveCache.set(id, { ...(this.liveCache.get(id) ?? {}), lastProbeError: error });
      return { ...this.getServer(id, overlay)!, trusted: isWorkspaceMcpTrusted(rec, opts), lastProbeError: error, source: 'fallback', error };
    }
  }

  /** Runs a bounded live probe (backwards-compatible with `mcp:probeTools`) and returns SHA-256 pinned tools. */
  async probeServerTools(input: { serverId: string; scope?: 'workspace' | 'global' } & McpTrustOptions): Promise<McpProbeToolsResult> {
    const res = await this.inspectServer(input.serverId, { timeoutMs: 3000, trustWorkspaceServer: input.trustWorkspaceServer, trustedWorkspaceServers: input.trustedWorkspaceServers });
    return { serverId: res.serverId, ok: res.source === 'live', source: res.source, pinnedTools: res.pinnedTools, ...(res.error ? { error: res.error } : {}) };
  }

  /** Closes all persistent stdio MCP sessions (and their child processes); the registry stays usable and respawns lazily. */
  dispose(): void { this.pool.closeAll(); }

  /** Executes an MCP tool with workspace trust gating, SHA-256 anti-rug-pull check, DLP scrubbing, and 64 KB cap. */
  async callTool(serverId: string, toolName: string, args: Record<string, unknown> = {}, opts?: McpExecOptions): Promise<McpCallToolResult> {
    const rec = this.loadMerged().get(validateId(serverId));
    return rec ? executeCallTool(rec, toolName, args, { ...opts, cwd: this.workspaceDir || undefined, pool: this.pool }) : { ok: false, content: null, text: '', error: `Unknown MCP server "${serverId}".` };
  }

  /** Reads an MCP resource URI with workspace trust gating, DLP scrubbing, and 64 KB cap. */
  async readResource(serverId: string, uri: string, opts?: McpExecOptions): Promise<McpReadResourceResult> {
    const rec = this.loadMerged().get(validateId(serverId));
    return rec ? executeReadResource(rec, uri, { ...opts, cwd: this.workspaceDir || undefined, pool: this.pool }) : { ok: false, contents: null, text: '', error: `Unknown MCP server "${serverId}".` };
  }

  /** Fetches an MCP prompt with workspace trust gating, DLP scrubbing, and 64 KB cap. */
  async getPrompt(serverId: string, name: string, args?: Record<string, string>, opts?: McpExecOptions): Promise<McpGetPromptResult> {
    const rec = this.loadMerged().get(validateId(serverId));
    return rec ? executeGetPrompt(rec, name, args, { ...opts, cwd: this.workspaceDir || undefined, pool: this.pool }) : { ok: false, messages: null, text: '', error: `Unknown MCP server "${serverId}".` };
  }
}
