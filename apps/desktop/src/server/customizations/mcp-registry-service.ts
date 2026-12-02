/**
 * @fileoverview Matrix-native global and workspace MCP registry CRUD, SHA-256 tool pinning,
 * live paginated inspection, per-tool toggles, and DLP-scrubbed tool/resource/prompt execution.
 */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { McpProbeToolsResult, McpServerUpsertInput } from '../../ipc/harness-contracts.ts';
import {
  executeCallTool, executeGetPrompt, executeReadResource, executeServerInspect, isWorkspaceMcpTrusted,
  type McpCallToolResult, type McpExecOptions, type McpGetPromptResult, type McpReadResourceResult, type McpTrustOptions,
} from './mcp-execution.helper.ts';
import { McpSessionPool } from './mcp-session-pool.helper.ts';
import type { GlobalVaultStore } from '../registry/global-vault-store.ts';
import { assertNoPlaintextSecrets } from './mcp-vault-secrets.helper.ts';
import {
  applyWorkspaceOverlay, assertApprovalPolicy, assertScope, buildRecord, cleanStrArr, cleanStrMap,
  normalizeTools, pinTools, probedToManualTools, readConfigFile, SERVER_ID_RE, validateId, writeConfigFile,
  type InternalServerRecord, type McpRegistryOptions, type McpRegistryScope,
  type McpServerCatalogItem, type McpServerConfigRecord, type McpWorkspaceOverlay, type StoredMcpEntry,
} from './mcp-registry.helper.ts';

export type { McpCallToolResult, McpExecOptions, McpGetPromptResult, McpReadResourceResult };
export type {
  McpApprovalPolicy, McpManualToolItem, McpOAuthConfig, McpPinnedToolSummary,
  McpRegistryOptions, McpRegistryScope, McpScope, McpServerCatalogItem, McpServerConfigRecord, McpWorkspaceOverlay,
} from './mcp-registry.helper.ts';

const stripSecrets = ({ env: _e, headers: _h, ...rec }: InternalServerRecord): McpServerConfigRecord => ({
  ...rec, args: [...rec.args], envKeys: [...rec.envKeys], headerKeys: [...rec.headerKeys], disabledTools: [...(rec.disabledTools ?? [])],
  manualTools: rec.manualTools.map((m) => structuredClone(m)), pinnedTools: rec.pinnedTools.map((t) => structuredClone(t)),
  ...(rec.resources ? { resources: structuredClone(rec.resources) } : {}), ...(rec.resourceTemplates ? { resourceTemplates: structuredClone(rec.resourceTemplates) } : {}),
  ...(rec.prompts ? { prompts: structuredClone(rec.prompts) } : {}), ...(rec.serverInfo ? { serverInfo: structuredClone(rec.serverInfo) } : {}), ...(rec.oauth ? { oauth: structuredClone(rec.oauth) } : {}),
});

/** Manages Matrix-native global and workspace MCP servers with SHA-256 pins and safe execution. */
export class McpRegistryService {
  private workspaceDir: string;
  private readonly homeDir: string;
  private readonly globalConfigPath: string;
  private readonly globalVault?: GlobalVaultStore;
  private readonly liveCache = new Map<string, Partial<StoredMcpEntry>>();
  private readonly pool = new McpSessionPool();

  constructor(workspaceDir: string, options?: McpRegistryOptions) {
    this.workspaceDir = workspaceDir?.trim() ? resolve(workspaceDir) : '';
    this.homeDir = options?.homeDir?.trim() || homedir();
    this.globalVault = options?.globalVault;
    this.globalConfigPath = resolve(options?.mcpGlobalPath?.trim() || process.env.MATRIX_MCP_GLOBAL_PATH?.trim() || join(this.homeDir, '.matrix', 'mcp.json'));
  }

  getHomeDir(): string { return this.homeDir; }
  getWorkspaceDir(): string { return this.workspaceDir; }
  getVaultStore(): GlobalVaultStore | undefined { return this.globalVault; }
  /** Returns active global and workspace `mcp.json` file paths. */
  getScopePaths(): Array<{ scope: McpRegistryScope; filePath: string }> {
    return this.workspaceDir ? [{ scope: 'global', filePath: this.globalConfigPath }, { scope: 'workspace', filePath: this.scopePath('workspace') }] : [{ scope: 'global', filePath: this.globalConfigPath }];
  }
  invalidateCache(): void { this.liveCache.clear(); this.pool.closeAll(); }
  setWorkspaceDir(dir: string): void { this.workspaceDir = dir?.trim() ? resolve(dir) : ''; this.invalidateCache(); }

  private scopePath(scope: McpRegistryScope): string {
    if (scope === 'workspace' && !this.workspaceDir) throw new Error('No active project workspace is open');
    return scope === 'global' ? this.globalConfigPath : join(this.workspaceDir, '.matrix', 'mcp.json');
  }

  private loadMerged(): Map<string, InternalServerRecord> {
    const map = new Map<string, InternalServerRecord>();
    for (const { scope, filePath } of this.getScopePaths()) {
      for (const [id, entry] of Object.entries(readConfigFile(filePath))) { if (SERVER_ID_RE.test(id) && entry && typeof entry === 'object') map.set(id, buildRecord(id, scope, entry, map.get(id))); }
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
    const approvalPolicy = assertApprovalPolicy(input.approvalPolicy);
    const filePath = this.scopePath(scope), entries = readConfigFile(filePath), prev = entries[serverId] ?? {};
    const manualTools = input.manualTools !== undefined ? normalizeTools(input.manualTools) : (prev.manualTools ? normalizeTools(prev.manualTools) : this.loadMerged().get(serverId)?.manualTools ?? []);
    const disabledTools = input.disabledTools !== undefined ? cleanStrArr(input.disabledTools) : cleanStrArr(prev.disabledTools);
    const env = input.env !== undefined ? cleanStrMap(input.env) : prev.env, headers = input.headers !== undefined ? cleanStrMap(input.headers) : prev.headers;
    assertNoPlaintextSecrets({ env: input.env !== undefined ? env : undefined, headers: input.headers !== undefined ? headers : undefined });
    const envKeys = input.envKeys !== undefined ? cleanStrArr(input.envKeys) : (env ? Object.keys(env) : prev.envKeys);
    const persistent = typeof input.persistent === 'boolean' ? input.persistent : prev.persistent, perWorkspace = typeof input.perWorkspace === 'boolean' ? input.perWorkspace : prev.perWorkspace;
    const nextPolicy = approvalPolicy ?? prev.approvalPolicy, oauth = input.oauth !== undefined ? input.oauth : prev.oauth;
    entries[serverId] = {
      ...prev, transport: input.transport, mode: input.mode, enabled: input.enabled ?? prev.enabled ?? true,
      ...(input.command !== undefined ? { command: input.command.trim() || undefined } : {}), ...(input.args !== undefined ? { args: cleanStrArr(input.args) } : {}),
      ...(envKeys ? { envKeys } : {}), ...(env ? { env } : {}), ...(input.url !== undefined ? { url: input.url.trim() || undefined } : {}), ...(headers ? { headers } : {}),
      disabledTools, manualTools, ...(typeof persistent === 'boolean' ? { persistent } : {}), ...(typeof perWorkspace === 'boolean' ? { perWorkspace } : {}),
      ...(nextPolicy ? { approvalPolicy: nextPolicy } : {}), ...(oauth ? { oauth } : {}), pinnedTools: pinTools(serverId, manualTools, input.mode, input.transport, disabledTools),
    };
    writeConfigFile(filePath, entries);
    this.liveCache.delete(serverId); this.pool.closeServer(serverId);
    return this.getServer(serverId)!;
  }

  /** Deletes a user-defined MCP server from workspace or global `mcp.json`. */
  deleteServer(input: { serverId: string; scope: McpRegistryScope }): { deleted: boolean; serverId: string } {
    const serverId = validateId(input?.serverId), filePath = this.scopePath(assertScope(input?.scope)), entries = readConfigFile(filePath);
    if (!Object.prototype.hasOwnProperty.call(entries, serverId)) return { deleted: false, serverId };
    delete entries[serverId]; writeConfigFile(filePath, entries); this.liveCache.delete(serverId); this.pool.closeServer(serverId);
    return { deleted: true, serverId };
  }

  /** Enables or disables a single MCP tool in `mcp.json` (when global/workspace) or in-memory cache. */
  setToolEnabled(serverId: string, toolName: string, enabled: boolean, scope?: McpRegistryScope): McpServerCatalogItem {
    const id = validateId(serverId), tool = toolName?.trim();
    if (!tool) throw new Error('toolName is required.');
    const rec = this.loadMerged().get(id);
    if (!rec) throw new Error(`Unknown MCP server "${id}".`);
    const nextDisabled = new Set(rec.disabledTools ?? []);
    if (enabled) nextDisabled.delete(tool); else nextDisabled.add(tool);
    const disabledTools = [...nextDisabled];
    const targetScope = scope ?? rec.scope;
    if (targetScope === 'global' || this.workspaceDir) {
      const filePath = this.scopePath(targetScope), entries = readConfigFile(filePath);
      if (entries[id] || scope) { entries[id] = { ...(entries[id] ?? { transport: rec.transport, mode: rec.mode }), disabledTools }; writeConfigFile(filePath, entries); }
    }
    this.liveCache.set(id, { ...(this.liveCache.get(id) ?? {}), disabledTools });
    return this.getServer(id)!;
  }

  private execBase(opts?: McpExecOptions) {
    return {
      ...opts, cwd: this.workspaceDir || undefined, workspaceDir: this.workspaceDir || undefined, pool: this.pool,
      vaultSecrets: this.globalVault?.secrets, dlpFirewall: opts?.dlpFirewall ?? this.globalVault?.dlpFirewall,
    };
  }

  /** Runs paginated live inspection, caches tools/resources/prompts/serverInfo, and persists global/workspace pins. */
  async inspectServer(
    serverId: string, opts?: { timeoutMs?: number; dlpFirewall?: McpExecOptions['dlpFirewall']; workspaceOverlay?: McpWorkspaceOverlay } & McpTrustOptions,
  ): Promise<McpServerCatalogItem & { source: 'live' | 'fallback'; error?: string }> {
    const id = validateId(serverId), rec = this.loadMerged().get(id);
    if (!rec) throw new Error(`Unknown MCP server "${id}".`);
    const overlay: McpWorkspaceOverlay | undefined = opts?.trustWorkspaceServer
      ? { ...opts.workspaceOverlay, trustedWorkspaceMcpServers: [...new Set([...(opts.workspaceOverlay?.trustedWorkspaceMcpServers ?? []), id])] }
      : opts?.workspaceOverlay;
    try {
      const live = await executeServerInspect(rec, this.execBase(opts));
      const manualTools = probedToManualTools(live.tools);
      const patch: Partial<StoredMcpEntry> = {
        manualTools, pinnedTools: pinTools(id, manualTools, rec.mode, rec.transport, rec.disabledTools),
        resources: live.resources, resourceTemplates: live.resourceTemplates, prompts: live.prompts,
        ...(live.serverInfo ? { serverInfo: live.serverInfo } : {}), lastProbeError: undefined,
      };
      this.liveCache.set(id, { ...(this.liveCache.get(id) ?? {}), ...patch });
      const filePath = this.scopePath(rec.scope), entries = readConfigFile(filePath);
      if (entries[id]) { entries[id] = { ...entries[id], ...patch }; writeConfigFile(filePath, entries); }
      return { ...this.getServer(id, overlay)!, source: 'live' };
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err), dlp = opts?.dlpFirewall ?? this.globalVault?.dlpFirewall;
      const error = dlp ? dlp.scrub(raw).sanitizedText : raw;
      this.liveCache.set(id, { ...(this.liveCache.get(id) ?? {}), lastProbeError: error });
      return { ...this.getServer(id, overlay)!, trusted: isWorkspaceMcpTrusted(rec, opts), lastProbeError: error, source: 'fallback', error };
    }
  }

  /** Runs a bounded live probe (backwards-compatible with `mcp:probeTools`) and returns SHA-256 pinned tools. */
  async probeServerTools(input: { serverId: string; scope?: McpRegistryScope } & McpTrustOptions): Promise<McpProbeToolsResult> {
    const res = await this.inspectServer(input.serverId, { timeoutMs: 3000, trustWorkspaceServer: input.trustWorkspaceServer, trustedWorkspaceServers: input.trustedWorkspaceServers });
    return { serverId: res.serverId, ok: res.source === 'live', source: res.source, pinnedTools: res.pinnedTools, ...(res.error ? { error: res.error } : {}) };
  }

  /** Closes all persistent stdio MCP sessions (and their child processes); the registry stays usable and respawns lazily. */
  dispose(): void { this.pool.closeAll(); }

  /** Executes an MCP tool with workspace trust gating, SHA-256 anti-rug-pull check, DLP scrubbing, and 64 KB cap. */
  async callTool(serverId: string, toolName: string, args: Record<string, unknown> = {}, opts?: McpExecOptions): Promise<McpCallToolResult> {
    const rec = this.loadMerged().get(validateId(serverId));
    return rec ? executeCallTool(rec, toolName, args, this.execBase(opts)) : { ok: false, content: null, text: '', error: `Unknown MCP server "${serverId}".` };
  }

  /** Reads an MCP resource URI with workspace trust gating, DLP scrubbing, and 64 KB cap. */
  async readResource(serverId: string, uri: string, opts?: McpExecOptions): Promise<McpReadResourceResult> {
    const rec = this.loadMerged().get(validateId(serverId));
    return rec ? executeReadResource(rec, uri, this.execBase(opts)) : { ok: false, contents: null, text: '', error: `Unknown MCP server "${serverId}".` };
  }

  /** Fetches an MCP prompt with workspace trust gating, DLP scrubbing, and 64 KB cap. */
  async getPrompt(serverId: string, name: string, args?: Record<string, string>, opts?: McpExecOptions): Promise<McpGetPromptResult> {
    const rec = this.loadMerged().get(validateId(serverId));
    return rec ? executeGetPrompt(rec, name, args, this.execBase(opts)) : { ok: false, messages: null, text: '', error: `Unknown MCP server "${serverId}".` };
  }
}
