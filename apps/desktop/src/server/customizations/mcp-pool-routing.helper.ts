/**
 * @fileoverview Scope-aware MCP pool router separating daemon-shared global servers
 * (`scope: 'global' && !perWorkspace`) from workspace-scoped / `perWorkspace` servers.
 */
import type { McpServerUpsertInput } from '../../ipc/harness-contracts.ts';
import {
  assertApprovalPolicy, cleanStrArr, cleanStrMap, normalizeTools, pinTools,
  type InternalServerRecord, type McpRegistryOptions, type McpRegistryScope, type McpServerConfigRecord, type StoredMcpEntry,
} from './mcp-registry.helper.ts';
import { assertNoPlaintextSecrets, detectPlaintextSecretsInConfig } from './mcp-vault-secrets.helper.ts';
import { McpDiagnosticsService, type McpHealthStatus, type McpLogEntry, type McpServerDiagnosticRecord } from './mcp-diagnostics.helper.ts';
import { McpHttpSessionPool } from './mcp-http-pool.helper.ts';
import type { McpOAuthDisconnectResult, McpOAuthService, McpOAuthStartResult } from './mcp-oauth-service.ts';
import type { McpOAuthStatus } from './mcp-oauth-store.ts';
import { McpSessionPool } from './mcp-session-pool.helper.ts';

export interface McpPoolRouterOptions {
  workspacePoolKey: string;
  pool: McpSessionPool;
  httpPool: McpHttpSessionPool;
  globalPool?: McpSessionPool;
  globalHttpPool?: McpHttpSessionPool;
  diagnostics: McpDiagnosticsService;
  oauthService?: McpOAuthService;
}

export interface RoutedPools {
  isGlobalShared: boolean;
  poolKey: string;
  stdioPool: McpSessionPool;
  httpPool: McpHttpSessionPool;
}

/** Routes MCP server sessions and diagnostics between daemon-global and per-workspace pools. */
export class McpPoolRouter {
  private readonly workspacePoolKey: string;
  private readonly pool: McpSessionPool;
  private readonly httpPool: McpHttpSessionPool;
  private readonly globalPool?: McpSessionPool;
  private readonly globalHttpPool?: McpHttpSessionPool;
  readonly diagnostics: McpDiagnosticsService;
  readonly oauthService?: McpOAuthService;

  constructor(opts: McpPoolRouterOptions) {
    this.workspacePoolKey = opts.workspacePoolKey;
    this.pool = opts.pool;
    this.httpPool = opts.httpPool;
    this.globalPool = opts.globalPool;
    this.globalHttpPool = opts.globalHttpPool;
    this.diagnostics = opts.diagnostics;
    this.oauthService = opts.oauthService;
  }

  /** Selects the stdio/HTTP pools and `poolKey` for `rec`. */
  route(rec: Pick<InternalServerRecord, 'scope' | 'perWorkspace' | 'transport'>): RoutedPools {
    const isGlobalShared = rec.scope === 'global' && !rec.perWorkspace;
    const useGlobal = isGlobalShared && (rec.transport === 'stdio' ? Boolean(this.globalPool) : Boolean(this.globalHttpPool));
    if (useGlobal) {
      return {
        isGlobalShared: true,
        poolKey: 'global',
        stdioPool: this.globalPool ?? this.pool,
        httpPool: this.globalHttpPool ?? this.httpPool,
      };
    }
    return {
      isGlobalShared,
      poolKey: this.workspacePoolKey,
      stdioPool: this.pool,
      httpPool: this.httpPool,
    };
  }

  /** Closes `serverId` in the pool(s) matching its scope (used on upsert/delete). */
  closeServerForScope(serverId: string, scope: McpRegistryScope, perWorkspace?: boolean): void {
    this.pool.closeServer(serverId);
    void this.httpPool.closeServer(this.workspacePoolKey, serverId);
    void this.httpPool.closeServer('global', serverId);
    if (scope === 'global') {
      if (!perWorkspace || this.globalPool) this.globalPool?.closeServer(serverId);
      if (!perWorkspace || this.globalHttpPool) void this.globalHttpPool?.closeServer('global', serverId);
    }
  }

  /** Disposes ONLY workspace-owned pools; daemon-global pools remain alive for other workspaces. */
  disposeWorkspacePools(): void {
    this.pool.shutdown();
    void this.httpPool.dispose();
  }

  /** Returns live diagnostics for configured servers (synthesizing `stopped` when never started). */
  getDiagnostics(records: readonly InternalServerRecord[], serverId?: string): McpServerDiagnosticRecord[] {
    if (serverId) {
      const rec = records.find((r) => r.serverId === serverId);
      if (!rec) return this.diagnostics.getDiagnostics({ poolKeys: ['global', this.workspacePoolKey], serverId });
      const { poolKey } = this.route(rec);
      return [this.diagnostics.getEntry(poolKey, serverId) ?? { poolKey, serverId, status: 'stopped', lastCheckedAt: '', logCount: 0 }];
    }
    const out: McpServerDiagnosticRecord[] = [];
    for (const rec of records) {
      const { poolKey } = this.route(rec);
      out.push(this.diagnostics.getEntry(poolKey, rec.serverId) ?? { poolKey, serverId: rec.serverId, status: 'stopped', lastCheckedAt: '', logCount: 0 });
    }
    return out;
  }

  /** Returns bounded DLP-scrubbed diagnostic logs for `serverId`. */
  getLogs(rec: InternalServerRecord | undefined, serverId: string, limit?: number): McpLogEntry[] {
    const poolKey = rec ? this.route(rec).poolKey : this.workspacePoolKey;
    return this.diagnostics.getLogs(poolKey, serverId, limit);
  }

  /** Closes both stdio and HTTP sessions for `rec` cleanly and records `stopped` status. */
  async restartServer(rec: InternalServerRecord): Promise<{ ok: boolean; serverId: string; poolKey: string; status: McpHealthStatus }> {
    const { poolKey, stdioPool, httpPool } = this.route(rec);
    stdioPool.closeServer(rec.serverId);
    await httpPool.closeServer(poolKey, rec.serverId);
    this.diagnostics.appendLog(poolKey, rec.serverId, { level: 'info', stream: 'lifecycle', message: 'MCP server restarted (sessions closed).' });
    this.diagnostics.recordStatus(poolKey, rec.serverId, { status: 'stopped', pid: null, sessionId: null });
    return { ok: true, serverId: rec.serverId, poolKey, status: 'stopped' };
  }

  /** Starts an OAuth 2.1 + PKCE authorization flow for `rec` scoped to its routed pool. */
  async startOAuth(rec: InternalServerRecord, opts?: { redirectBaseUrl?: string }): Promise<McpOAuthStartResult> {
    if (!this.oauthService) throw new Error('OAuth service is not configured.');
    const { poolKey, httpPool } = this.route(rec);
    return this.oauthService.startOAuth(rec, {
      poolKey, redirectBaseUrl: opts?.redirectBaseUrl, onConnected: () => httpPool.closeServer(poolKey, rec.serverId),
    });
  }

  /** Returns sanitized OAuth connection status for `rec`. */
  async getOAuthStatus(rec: InternalServerRecord): Promise<McpOAuthStatus> {
    const { poolKey } = this.route(rec);
    if (!this.oauthService) return { serverId: rec.serverId, tokenKey: `${poolKey}::${rec.serverId}`, connected: false, hasRefreshToken: false };
    return this.oauthService.getStatus(rec, { poolKey });
  }

  /** Wipes OAuth tokens for `rec` and closes its pooled HTTP session (`DELETE`). */
  async disconnectOAuth(rec: InternalServerRecord): Promise<McpOAuthDisconnectResult> {
    const { poolKey, httpPool } = this.route(rec);
    if (!this.oauthService) { await httpPool.closeServer(poolKey, rec.serverId); return { ok: true, serverId: rec.serverId, disconnected: false }; }
    return this.oauthService.disconnect(rec, { poolKey, closeHttpSession: () => httpPool.closeServer(poolKey, rec.serverId) });
  }
}

/** Strips raw `env`/`headers` from an internal server record for safe catalog/IPC responses. */
export const stripMcpSecrets = ({ env, headers, ...rec }: InternalServerRecord): McpServerConfigRecord => ({
  ...rec, args: [...rec.args], envKeys: [...rec.envKeys], headerKeys: [...rec.headerKeys], disabledTools: [...(rec.disabledTools ?? [])],
  manualTools: rec.manualTools.map((m) => structuredClone(m)), pinnedTools: rec.pinnedTools.map((t) => structuredClone(t)),
  ...(detectPlaintextSecretsInConfig({ env, headers }).length > 0 ? { hasPlaintextSecrets: true } : {}),
  ...(rec.resources ? { resources: structuredClone(rec.resources) } : {}), ...(rec.resourceTemplates ? { resourceTemplates: structuredClone(rec.resourceTemplates) } : {}),
  ...(rec.prompts ? { prompts: structuredClone(rec.prompts) } : {}), ...(rec.serverInfo ? { serverInfo: structuredClone(rec.serverInfo) } : {}), ...(rec.oauth ? { oauth: structuredClone(rec.oauth) } : {}),
});

/** Constructs a scope-aware {@link McpPoolRouter} from `McpRegistryOptions`. */
export function createMcpPoolRouter(options?: McpRegistryOptions): McpPoolRouter {
  const diagnostics = options?.diagnostics ?? new McpDiagnosticsService({ dlpFirewall: options?.globalVault?.dlpFirewall });
  const workspacePoolKey = options?.workspaceId?.trim() || 'workspace';
  const httpPool = options?.httpPool ?? new McpHttpSessionPool({ diagnostics });
  const pool = new McpSessionPool(undefined, { poolKey: workspacePoolKey, diagnostics, httpPool });
  return new McpPoolRouter({ workspacePoolKey, pool, httpPool, globalPool: options?.globalPool, globalHttpPool: options?.globalHttpPool, diagnostics, oauthService: options?.oauthService });
}

/** Builds a validated, secret-guarded `StoredMcpEntry` for `McpRegistryService.upsertServer`. */
export function buildUpsertStoredEntry(serverId: string, input: McpServerUpsertInput, prev: StoredMcpEntry, existing?: InternalServerRecord): StoredMcpEntry {
  if (!['stdio', 'sse', 'streamable-http'].includes(input.transport)) throw new Error(`Invalid MCP transport "${String(input.transport)}".`);
  if (input.mode !== 'eager' && input.mode !== 'lazy') throw new Error(`Invalid MCP mode "${String(input.mode)}".`);
  const approvalPolicy = assertApprovalPolicy(input.approvalPolicy);
  const manualTools = input.manualTools !== undefined ? normalizeTools(input.manualTools) : (prev.manualTools ? normalizeTools(prev.manualTools) : existing?.manualTools ?? []);
  const disabledTools = input.disabledTools !== undefined ? cleanStrArr(input.disabledTools) : cleanStrArr(prev.disabledTools);
  const env = input.env !== undefined ? cleanStrMap(input.env) : prev.env, headers = input.headers !== undefined ? cleanStrMap(input.headers) : prev.headers;
  assertNoPlaintextSecrets({ env: input.env !== undefined ? env : undefined, headers: input.headers !== undefined ? headers : undefined });
  const envKeys = input.envKeys !== undefined ? cleanStrArr(input.envKeys) : (env ? Object.keys(env) : prev.envKeys);
  const persistent = typeof input.persistent === 'boolean' ? input.persistent : prev.persistent, perWorkspace = typeof input.perWorkspace === 'boolean' ? input.perWorkspace : prev.perWorkspace;
  const nextPolicy = approvalPolicy ?? prev.approvalPolicy, oauth = input.oauth !== undefined ? input.oauth : prev.oauth;
  return {
    ...prev, transport: input.transport, mode: input.mode, enabled: input.enabled ?? prev.enabled ?? true,
    ...(input.command !== undefined ? { command: input.command.trim() || undefined } : {}), ...(input.args !== undefined ? { args: cleanStrArr(input.args) } : {}),
    ...(envKeys ? { envKeys } : {}), ...(env ? { env } : {}), ...(input.url !== undefined ? { url: input.url.trim() || undefined } : {}), ...(headers ? { headers } : {}),
    disabledTools, manualTools, ...(typeof persistent === 'boolean' ? { persistent } : {}), ...(typeof perWorkspace === 'boolean' ? { perWorkspace } : {}),
    ...(nextPolicy ? { approvalPolicy: nextPolicy } : {}), ...(oauth ? { oauth } : {}), pinnedTools: pinTools(serverId, manualTools, input.mode, input.transport, disabledTools),
  };
}
