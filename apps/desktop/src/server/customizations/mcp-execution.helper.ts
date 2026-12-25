/**
 * @fileoverview Safe MCP server inspection and tool/resource/prompt execution helper
 * enforcing workspace trust gating, ADR D12 SHA-256 rug-pull checks, DLP scrubbing, and 64 KB caps.
 */
import { computeToolSchemaHash } from '../../../../../packages/matrix-core/src/index.ts';
import { DlpSecretFirewall } from '../../../../../packages/security-vault/src/index.ts';
import { DEFAULT_MCP_TIMEOUT_MS, listAllPaginated, McpRpcError, runHttpMcpSession, runStdioMcpSession, type McpRpcClient, type McpServerInspectResult } from './mcp-probe-helper.ts';
import { inspectViaRpc, normalizeProbedTools } from './mcp-client-stdio.helper.ts';
import { POOLED_CALL_TIMEOUT_MS, type McpSessionPool } from './mcp-session-pool.helper.ts';
import type { McpHttpSessionPool } from './mcp-http-pool.helper.ts';
import type { McpDiagnosticsService } from './mcp-diagnostics.helper.ts';
import type { McpOAuthService } from './mcp-oauth-service.ts';
import { applyHeadlessBrowserArgs, browserPreviewStore, extractAllBrowserImageFrames } from './browser-preview.helper.ts';
import type { InternalServerRecord } from './mcp-registry.helper.ts';
import type { GlobalVaultSecretsStore } from '../registry/global-vault-secrets.ts';
import { resolveVaultRefsForServer } from './mcp-vault-secrets.helper.ts';

export const MAX_MCP_RESULT_BYTES = 64 * 1024;
const HASH_DRIFT_ERROR = 'MCP tool schema hash changed (potential rug-pull); re-inspect and re-approve before calling.';

export interface McpTrustOptions { trustWorkspaceServer?: boolean; workspaceTrusted?: boolean; trustedWorkspaceServers?: readonly string[]; }
export interface McpExecOptions extends McpTrustOptions { reapprove?: boolean; timeoutMs?: number; dlpFirewall?: DlpSecretFirewall; signal?: AbortSignal; }
/** Internal execution options injected by `McpRegistryService` (not part of the public IPC surface). */
export type McpInternalExecOptions = McpExecOptions & {
  cwd?: string; workspaceDir?: string; pool?: McpSessionPool; httpPool?: McpHttpSessionPool;
  poolKey?: string; diagnostics?: McpDiagnosticsService; vaultSecrets?: GlobalVaultSecretsStore; oauthService?: McpOAuthService;
  eventBus?: { publish(evt: { topic: string; source: string; workspaceId?: string; payload: Record<string, unknown> }): unknown };
};
export interface McpCallToolResult { ok: boolean; content: unknown; text: string; isError?: boolean; hashDrift?: boolean; error?: string; imageDataUrl?: string; imageDataUrls?: string[]; }
export interface McpReadResourceResult { ok: boolean; contents: unknown; text: string; error?: string; }
export interface McpGetPromptResult { ok: boolean; description?: string; messages: unknown; text: string; error?: string; }

/** Returns whether a server is permitted to spawn/connect under the workspace trust gate. */
export const isWorkspaceMcpTrusted = (rec: InternalServerRecord, opts?: McpTrustOptions & { vaultSecrets?: GlobalVaultSecretsStore; workspaceDir?: string }): boolean =>
  rec.scope !== 'workspace' ? true
    : opts?.vaultSecrets ? opts.vaultSecrets.isWorkspaceTrusted(opts.workspaceDir ?? '')
      : rec.transport !== 'stdio' || Boolean(opts?.trustWorkspaceServer || opts?.workspaceTrusted || rec.trusted || opts?.trustedWorkspaceServers?.includes(rec.serverId));

function createScrubber(rec: InternalServerRecord, dlp?: DlpSecretFirewall): (text: string) => string {
  const base = dlp ?? new DlpSecretFirewall(), eph = new DlpSecretFirewall();
  let extra = false;
  for (const map of [rec.env, rec.headers]) {
    for (const [k, v] of Object.entries(map ?? {})) if (typeof v === 'string' && v.length >= 8) { eph.registerSecret(`mcp-${k}`, v); extra = true; }
  }
  return (text: string): string => { const s = base.scrub(text).sanitizedText; return extra ? eph.scrub(s).sanitizedText : s; };
}

/** Caps a UTF-8 string to `maxBytes` (default 64 KB) with a clean truncation notice. */
export function capUtf8Bytes(input: string, maxBytes = MAX_MCP_RESULT_BYTES): string {
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input;
  const suffix = '\n…[truncated at 64 KB]', budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let end = Math.min(input.length, budget);
  while (end > 0 && Buffer.byteLength(input.slice(0, end), 'utf8') > budget) end -= Math.max(1, Math.floor((end - budget / 2) / 4));
  return `${input.slice(0, end)}${suffix}`;
}

function stripBinaryImageBlocks(raw: unknown): unknown {
  const mapItem = (item: unknown): unknown => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const obj = item as Record<string, unknown>;
    if (obj.type === 'image' && typeof obj.data === 'string' && obj.data.length > 0) {
      const mime = typeof obj.mimeType === 'string' && obj.mimeType.startsWith('image/') ? obj.mimeType : 'image/png';
      const kb = Math.max(1, Math.round((obj.data.length * 3) / 4 / 1024));
      return { type: 'image', mimeType: mime, omitted: true, note: `Image (${mime}, ~${kb} KB) captured and attached separately.` };
    }
    if (obj.type === 'resource' && obj.resource && typeof obj.resource === 'object') {
      const res = obj.resource as Record<string, unknown>;
      if (typeof res.blob === 'string' && res.blob.length > 0 && typeof res.mimeType === 'string' && res.mimeType.startsWith('image/')) {
        const kb = Math.max(1, Math.round((res.blob.length * 3) / 4 / 1024));
        return { type: 'image', mimeType: res.mimeType, omitted: true, note: `Image (${res.mimeType}, ~${kb} KB) captured and attached separately.` };
      }
    }
    return item;
  };
  return Array.isArray(raw) ? raw.map(mapItem) : mapItem(raw);
}

const scrubValue = (v: unknown, scrub: (s: string) => string): unknown =>
  typeof v === 'string' ? scrub(v) : Array.isArray(v) ? v.map((i) => scrubValue(i, scrub))
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, val]) => [k, scrubValue(val, scrub)])) : v;

function capStructured(value: unknown, scrub: (s: string) => string): unknown {
  const scrubbed = scrubValue(value, scrub), json = JSON.stringify(scrubbed);
  return typeof json === 'string' && Buffer.byteLength(json, 'utf8') <= MAX_MCP_RESULT_BYTES
    ? scrubbed : { truncated: true, text: capUtf8Bytes(json ?? String(scrubbed ?? ''), MAX_MCP_RESULT_BYTES) };
}

function extractText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (!Array.isArray(raw)) return raw == null ? '' : JSON.stringify(raw, null, 2);
  return raw.map((item) => {
    if (typeof item === 'string') return item;
    if (!item || typeof item !== 'object') return String(item ?? '');
    const obj = item as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
    if (typeof obj.content === 'string') return obj.content;
    if (obj.content && typeof obj.content === 'object' && typeof (obj.content as Record<string, unknown>).text === 'string') {
      return String((obj.content as Record<string, unknown>).text);
    }
    return JSON.stringify(obj);
  }).filter(Boolean).join('\n');
}

const isStdio = (rec: InternalServerRecord): boolean => rec.transport === 'stdio' && Boolean(rec.command);
const isHttp = (rec: InternalServerRecord): boolean => (rec.transport === 'sse' || rec.transport === 'streamable-http') && Boolean(rec.url);
const stdioOpts = (rec: InternalServerRecord, timeoutMs: number, opts: McpInternalExecOptions, pooled: boolean) => ({
  command: rec.command!, args: applyHeadlessBrowserArgs(rec, browserPreviewStore.getState().headless), env: rec.env, cwd: opts.cwd, timeoutMs,
  ...(!pooled && opts.diagnostics && opts.poolKey ? { onStderrLine: (line: string) => { opts.diagnostics?.appendLog(opts.poolKey!, rec.serverId, { level: 'warn', stream: 'stderr', message: line }); } } : {}),
});
const httpOpts = (rec: InternalServerRecord, timeoutMs: number, opts: McpInternalExecOptions, bearerToken?: string | null) => ({
  url: rec.url!, transport: rec.transport as 'sse' | 'streamable-http', timeoutMs,
  headers: bearerToken && !Object.keys(rec.headers ?? {}).some((k) => k.toLowerCase() === 'authorization') ? { ...(rec.headers ?? {}), Authorization: `Bearer ${bearerToken}` } : rec.headers,
  ...(rec.persistent !== false && opts.httpPool ? { httpPool: opts.httpPool, poolKey: opts.poolKey, serverId: rec.serverId } : {}),
});

async function resolveRec(rec: InternalServerRecord, opts: McpInternalExecOptions): Promise<InternalServerRecord> {
  const r = await resolveVaultRefsForServer({ server: rec, scope: rec.scope, workspaceDir: opts.workspaceDir ?? opts.cwd, vaultSecrets: opts.vaultSecrets, dlpFirewall: opts.dlpFirewall });
  return { ...rec, ...(r.env ? { env: r.env } : {}), ...(r.headers ? { headers: r.headers } : {}) };
}

/** Runs `fn` over a pooled (when enabled) or one-shot stdio/HTTP MCP session. */
async function runSession<T>(rec: InternalServerRecord, timeoutMs: number, opts: McpInternalExecOptions, fn: (rpc: McpRpcClient) => Promise<T>): Promise<T> {
  if (isStdio(rec)) {
    const pooled = Boolean(opts.pool && rec.persistent !== false), sOpts = stdioOpts(rec, timeoutMs, opts, pooled);
    if (pooled) return opts.pool!.run(rec.serverId, sOpts, fn);
    const res = await runStdioMcpSession(sOpts, fn);
    if (opts.diagnostics && opts.poolKey) opts.diagnostics.recordStatus(opts.poolKey, rec.serverId, { status: 'connected', lastError: null });
    return res;
  }
  if (isHttp(rec)) {
    const execHttp = async (token: string | null): Promise<T> => {
      const res = await runHttpMcpSession(httpOpts(rec, timeoutMs, opts, token), fn);
      if (opts.diagnostics && opts.poolKey && (rec.transport === 'sse' || rec.persistent === false || !opts.httpPool)) opts.diagnostics.recordStatus(opts.poolKey, rec.serverId, { status: 'connected', lastError: null });
      return res;
    };
    if (!opts.oauthService) return execHttp(null);
    return opts.oauthService.executeWithToken(rec, { poolKey: opts.poolKey, onUnauthorized: () => opts.httpPool?.closeServer(opts.poolKey ?? 'default', rec.serverId) }, execHttp);
  }
  throw new Error(`MCP server "${rec.serverId}" has no live command or URL configured.`);
}

const recordExecErr = (rec: InternalServerRecord, opts: McpInternalExecOptions, msg: string): void => {
  if (!opts.diagnostics || !opts.poolKey) return;
  opts.diagnostics.recordStatus(opts.poolKey, rec.serverId, { status: /\b401\b|unauthorized/i.test(msg) ? 'auth_required' : 'error', lastError: msg });
};

const emitUntrustedMcp = (rec: InternalServerRecord, opts: McpInternalExecOptions): void => {
  try {
    opts.eventBus?.publish({
      topic: 'mcp.untrusted_workspace',
      source: 'mcp-execution',
      ...(opts.workspaceDir ? { workspaceId: opts.workspaceDir } : {}),
      payload: { serverId: rec.serverId, serverName: rec.name || rec.serverId, transport: rec.transport },
    });
  } catch { /* non-fatal */ }
};

/** Runs live paginated inspection over stdio or Streamable HTTP / Legacy SSE. */
export async function executeServerInspect(rec: InternalServerRecord, opts: { timeoutMs?: number; cwd?: string } & McpInternalExecOptions): Promise<McpServerInspectResult> {
  if (!isWorkspaceMcpTrusted(rec, opts)) { emitUntrustedMcp(rec, opts); throw new Error(`Workspace ${rec.transport} MCP server "${rec.serverId}" requires explicit user trust before spawning.`); }
  let scrub = createScrubber(rec, opts.dlpFirewall);
  try {
    const eff = await resolveRec(rec, opts); scrub = createScrubber(eff, opts.dlpFirewall);
    if (!isStdio(eff) && !isHttp(eff)) throw new Error('Server has no live command or URL configured; using pinned fallback catalog.');
    return scrubValue(await runSession(eff, opts.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS, opts, (rpc) => inspectViaRpc(rpc)), scrub) as McpServerInspectResult;
  } catch (err) {
    const msg = capUtf8Bytes(scrub(err instanceof Error ? err.message : String(err)));
    recordExecErr(rec, opts, msg); throw new Error(msg);
  }
}

/** Executes `tools/call` with trust gating, SHA-256 anti-rug-pull verification, DLP scrubbing, and 64 KB cap. */
export async function executeCallTool(rec: InternalServerRecord, toolName: string, args: Record<string, unknown>, opts: McpInternalExecOptions): Promise<McpCallToolResult> {
  let scrub = createScrubber(rec, opts.dlpFirewall);
  if (!isWorkspaceMcpTrusted(rec, opts)) { emitUntrustedMcp(rec, opts); return { ok: false, content: null, text: '', error: `Workspace ${rec.transport} MCP server "${rec.serverId}" is not trusted yet. Inspect and trust it before calling tools.` }; }
  const pinned = rec.pinnedTools.find((t) => t.name === toolName), manual = rec.manualTools.find((t) => t.name === toolName);
  if (pinned && manual && !opts.reapprove && computeToolSchemaHash({ name: manual.name, description: manual.description, parametersSchema: manual.parametersSchema }) !== pinned.pinnedHash) {
    return { ok: false, content: null, text: '', hashDrift: true, error: HASH_DRIFT_ERROR };
  }
  const timeoutMs = opts.timeoutMs ?? (opts.pool && isStdio(rec) && rec.persistent !== false ? POOLED_CALL_TIMEOUT_MS : DEFAULT_MCP_TIMEOUT_MS);
  try {
    const eff = await resolveRec(rec, opts); scrub = createScrubber(eff, opts.dlpFirewall);
    let rpcRes: Record<string, unknown>;
    if (pinned?.pinnedHash && !opts.reapprove) {
      const checked = await runSession(eff, timeoutMs, opts, async (rpc) => {
        try {
          const live = normalizeProbedTools(await listAllPaginated(rpc, 'tools/list', 'tools')).find((t) => t.name === toolName);
          if (live && computeToolSchemaHash({ name: live.name, description: live.description, parametersSchema: live.inputSchema }) !== pinned.pinnedHash) return { drifted: true as const };
        } catch (err) { if (!(err instanceof McpRpcError && err.code === -32601)) throw err; }
        return { drifted: false as const, res: await rpc.request('tools/call', { name: toolName, arguments: args }) };
      });
      if (checked.drifted) return { ok: false, content: null, text: '', hashDrift: true, error: HASH_DRIFT_ERROR };
      rpcRes = checked.res;
    } else rpcRes = await runSession(eff, timeoutMs, opts, (rpc) => rpc.request('tools/call', { name: toolName, arguments: args }));
    const raw = rpcRes.content ?? rpcRes, isError = Boolean(rpcRes.isError);
    const imageDataUrls = !isError ? extractAllBrowserImageFrames(raw, 2) : [];
    const imageDataUrl = imageDataUrls[0];
    const safeRaw = stripBinaryImageBlocks(raw);
    return {
      ok: !isError, isError, content: capStructured(safeRaw, scrub), text: capUtf8Bytes(scrub(extractText(safeRaw))),
      ...(imageDataUrl ? { imageDataUrl } : {}),
      ...(imageDataUrls.length > 1 ? { imageDataUrls } : {}),
    };
  } catch (err) {
    const msg = capUtf8Bytes(scrub(err instanceof Error ? err.message : String(err)));
    recordExecErr(rec, opts, msg); return { ok: false, content: null, text: '', error: msg };
  }
}

/** Executes `resources/read` with trust gating, DLP scrubbing, and 64 KB cap. */
export async function executeReadResource(rec: InternalServerRecord, uri: string, opts: McpInternalExecOptions): Promise<McpReadResourceResult> {
  let scrub = createScrubber(rec, opts.dlpFirewall);
  if (!isWorkspaceMcpTrusted(rec, opts)) { emitUntrustedMcp(rec, opts); return { ok: false, contents: null, text: '', error: `Workspace ${rec.transport} MCP server "${rec.serverId}" is not trusted yet.` }; }
  try {
    const eff = await resolveRec(rec, opts); scrub = createScrubber(eff, opts.dlpFirewall);
    const res = await runSession(eff, opts.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS, opts, (rpc) => rpc.request('resources/read', { uri })), raw = res.contents ?? res;
    return { ok: true, contents: capStructured(raw, scrub), text: capUtf8Bytes(scrub(extractText(raw))) };
  } catch (err) {
    const msg = capUtf8Bytes(scrub(err instanceof Error ? err.message : String(err)));
    recordExecErr(rec, opts, msg); return { ok: false, contents: null, text: '', error: msg };
  }
}

/** Executes `prompts/get` with trust gating, DLP scrubbing, and 64 KB cap. */
export async function executeGetPrompt(rec: InternalServerRecord, name: string, args: Record<string, string> | undefined, opts: McpInternalExecOptions): Promise<McpGetPromptResult> {
  let scrub = createScrubber(rec, opts.dlpFirewall);
  if (!isWorkspaceMcpTrusted(rec, opts)) { emitUntrustedMcp(rec, opts); return { ok: false, messages: null, text: '', error: `Workspace ${rec.transport} MCP server "${rec.serverId}" is not trusted yet.` }; }
  try {
    const eff = await resolveRec(rec, opts); scrub = createScrubber(eff, opts.dlpFirewall);
    const res = await runSession(eff, opts.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS, opts, (rpc) => rpc.request('prompts/get', { name, ...(args ? { arguments: args } : {}) }));
    const raw = res.messages ?? res, description = typeof res.description === 'string' ? capUtf8Bytes(scrub(res.description)) : undefined;
    return { ok: true, ...(description ? { description } : {}), messages: capStructured(raw, scrub), text: capUtf8Bytes(scrub(extractText(raw))) };
  } catch (err) {
    const msg = capUtf8Bytes(scrub(err instanceof Error ? err.message : String(err)));
    recordExecErr(rec, opts, msg); return { ok: false, messages: null, text: '', error: msg };
  }
}
