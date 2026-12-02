/**
 * @fileoverview Safe MCP server inspection and tool/resource/prompt execution helper
 * enforcing workspace trust gating, ADR D12 SHA-256 rug-pull checks, DLP scrubbing, and 64 KB caps.
 */
import { computeToolSchemaHash } from '../../../../../packages/matrix-core/src/index.ts';
import { DlpSecretFirewall } from '../../../../../packages/security-vault/src/index.ts';
import {
  callHttpMcpTool, DEFAULT_MCP_TIMEOUT_MS, getHttpMcpPrompt,
  inspectHttpMcpServer, inspectStdioMcpServer, listAllPaginated, McpRpcError, readHttpMcpResource,
  runHttpMcpSession, runStdioMcpSession,
  type McpRpcClient, type McpServerInspectResult,
} from './mcp-probe-helper.ts';
import { normalizeProbedTools } from './mcp-client-stdio.helper.ts';
import { POOLED_CALL_TIMEOUT_MS, type McpSessionPool } from './mcp-session-pool.helper.ts';
import { applyHeadlessBrowserArgs, browserPreviewStore, extractBrowserImageFrame } from './browser-preview.helper.ts';
import type { InternalServerRecord } from './mcp-registry.helper.ts';
import type { GlobalVaultSecretsStore } from '../registry/global-vault-secrets.ts';
import { resolveVaultRefsForServer } from './mcp-vault-secrets.helper.ts';

export const MAX_MCP_RESULT_BYTES = 64 * 1024;
const HASH_DRIFT_ERROR = 'MCP tool schema hash changed (potential rug-pull); re-inspect and re-approve before calling.';

export interface McpTrustOptions { trustWorkspaceServer?: boolean; workspaceTrusted?: boolean; trustedWorkspaceServers?: readonly string[]; }
export interface McpExecOptions extends McpTrustOptions { reapprove?: boolean; timeoutMs?: number; dlpFirewall?: DlpSecretFirewall; signal?: AbortSignal; }
/** Internal execution options injected by `McpRegistryService` (not part of the public IPC surface). */
export type McpInternalExecOptions = McpExecOptions & { cwd?: string; workspaceDir?: string; pool?: McpSessionPool; vaultSecrets?: GlobalVaultSecretsStore };
export interface McpCallToolResult { ok: boolean; content: unknown; text: string; isError?: boolean; hashDrift?: boolean; error?: string; imageDataUrl?: string; }
export interface McpReadResourceResult { ok: boolean; contents: unknown; text: string; error?: string; }
export interface McpGetPromptResult { ok: boolean; description?: string; messages: unknown; text: string; error?: string; }

/** Returns whether a server is permitted to spawn/connect under the workspace trust gate. */
export const isWorkspaceMcpTrusted = (rec: InternalServerRecord, opts?: McpTrustOptions): boolean =>
  rec.scope !== 'workspace' || rec.transport !== 'stdio'
  || Boolean(opts?.trustWorkspaceServer || opts?.workspaceTrusted || rec.trusted || opts?.trustedWorkspaceServers?.includes(rec.serverId));

function createScrubber(rec: InternalServerRecord, dlp?: DlpSecretFirewall): (text: string) => string {
  const base = dlp ?? new DlpSecretFirewall(), eph = new DlpSecretFirewall();
  let extra = false;
  for (const map of [rec.env, rec.headers]) {
    for (const [k, v] of Object.entries(map ?? {})) {
      if (typeof v === 'string' && v.length >= 8) { eph.registerSecret(`mcp-${k}`, v); extra = true; }
    }
  }
  return (text: string): string => { const s = base.scrub(text).sanitizedText; return extra ? eph.scrub(s).sanitizedText : s; };
}

/** Caps a UTF-8 string to `maxBytes` (default 64 KB) with a clean truncation notice. */
export function capUtf8Bytes(input: string, maxBytes = MAX_MCP_RESULT_BYTES): string {
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input;
  const suffix = '\nâ€¦[truncated at 64 KB]', budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let end = Math.min(input.length, budget);
  while (end > 0 && Buffer.byteLength(input.slice(0, end), 'utf8') > budget) end -= Math.max(1, Math.floor((end - budget / 2) / 4));
  return `${input.slice(0, end)}${suffix}`;
}

const scrubValue = (v: unknown, scrub: (s: string) => string): unknown =>
  typeof v === 'string' ? scrub(v)
    : Array.isArray(v) ? v.map((i) => scrubValue(i, scrub))
      : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, val]) => [k, scrubValue(val, scrub)])) : v;

function capStructured(value: unknown, scrub: (s: string) => string): unknown {
  const scrubbed = scrubValue(value, scrub), json = JSON.stringify(scrubbed);
  if (typeof json === 'string' && Buffer.byteLength(json, 'utf8') <= MAX_MCP_RESULT_BYTES) return scrubbed;
  return { truncated: true, text: capUtf8Bytes(json ?? String(scrubbed ?? ''), MAX_MCP_RESULT_BYTES) };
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

const stdioOpts = (rec: InternalServerRecord, timeoutMs: number, cwd?: string) => ({ command: rec.command!, args: applyHeadlessBrowserArgs(rec, browserPreviewStore.getState().headless), env: rec.env, cwd, timeoutMs });
const httpOpts = (rec: InternalServerRecord, timeoutMs: number) => ({ url: rec.url!, headers: rec.headers, transport: rec.transport as 'sse' | 'streamable-http', timeoutMs });
const isStdio = (rec: InternalServerRecord): boolean => rec.transport === 'stdio' && Boolean(rec.command);
const isHttp = (rec: InternalServerRecord): boolean => (rec.transport === 'sse' || rec.transport === 'streamable-http') && Boolean(rec.url);

async function resolveRec(rec: InternalServerRecord, opts: McpInternalExecOptions): Promise<InternalServerRecord> {
  const r = await resolveVaultRefsForServer({
    server: rec, scope: rec.scope, workspaceDir: opts.workspaceDir ?? opts.cwd,
    vaultSecrets: opts.vaultSecrets, dlpFirewall: opts.dlpFirewall,
  });
  return { ...rec, ...(r.env ? { env: r.env } : {}), ...(r.headers ? { headers: r.headers } : {}) };
}

/** Runs live paginated inspection over stdio or Streamable HTTP / Legacy SSE. */
export async function executeServerInspect(
  rec: InternalServerRecord, opts: { timeoutMs?: number; cwd?: string } & McpInternalExecOptions,
): Promise<McpServerInspectResult> {
  if (!isWorkspaceMcpTrusted(rec, opts)) throw new Error(`Workspace stdio MCP server "${rec.serverId}" requires explicit user trust before spawning.`);
  let scrub = createScrubber(rec, opts.dlpFirewall);
  try {
    const eff = await resolveRec(rec, opts);
    scrub = createScrubber(eff, opts.dlpFirewall);
    const timeoutMs = opts.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
    const raw = isStdio(eff) ? await inspectStdioMcpServer(stdioOpts(eff, timeoutMs, opts.cwd))
      : isHttp(eff) ? await inspectHttpMcpServer(httpOpts(eff, timeoutMs))
        : (() => { throw new Error('Server has no live command or URL configured; using pinned fallback catalog.'); })();
    return scrubValue(raw, scrub) as McpServerInspectResult;
  } catch (err) {
    throw new Error(capUtf8Bytes(scrub(err instanceof Error ? err.message : String(err))));
  }
}

/** Runs n over one MCP session: pooled/persistent for stdio (unless persistent: false), one-shot otherwise. */
const runSession = <T>(rec: InternalServerRecord, timeoutMs: number, cwd: string | undefined, fn: (rpc: McpRpcClient) => Promise<T>, pool?: McpSessionPool): Promise<T> => {
  if (isStdio(rec)) return pool && rec.persistent !== false ? pool.run(rec.serverId, stdioOpts(rec, timeoutMs, cwd), fn) : runStdioMcpSession(stdioOpts(rec, timeoutMs, cwd), fn);
  if (isHttp(rec)) return runHttpMcpSession(httpOpts(rec, timeoutMs), fn);
  throw new Error(`MCP server "${rec.serverId}" has no live command or URL configured.`);
};

/** Executes `tools/call` with trust gating, SHA-256 anti-rug-pull verification, DLP scrubbing, and 64 KB cap. */
export async function executeCallTool(
  rec: InternalServerRecord, toolName: string, args: Record<string, unknown>, opts: McpInternalExecOptions,
): Promise<McpCallToolResult> {
  let scrub = createScrubber(rec, opts.dlpFirewall);
  if (!isWorkspaceMcpTrusted(rec, opts)) return { ok: false, content: null, text: '', error: `Workspace stdio MCP server "${rec.serverId}" is not trusted yet. Inspect and trust it before calling tools.` };
  const pinned = rec.pinnedTools.find((t) => t.name === toolName), manual = rec.manualTools.find((t) => t.name === toolName);
  if (pinned && manual && !opts.reapprove && computeToolSchemaHash({ name: manual.name, description: manual.description, parametersSchema: manual.parametersSchema }) !== pinned.pinnedHash) {
    return { ok: false, content: null, text: '', hashDrift: true, error: HASH_DRIFT_ERROR };
  }
  const timeoutMs = opts.timeoutMs ?? (opts.pool && isStdio(rec) && rec.persistent !== false ? POOLED_CALL_TIMEOUT_MS : DEFAULT_MCP_TIMEOUT_MS);
  try {
    const eff = await resolveRec(rec, opts);
    scrub = createScrubber(eff, opts.dlpFirewall);
    let rpcRes: Record<string, unknown>;
    if (pinned?.pinnedHash && !opts.reapprove) {
      const checked = await runSession(eff, timeoutMs, opts.cwd, async (rpc) => {
        try {
          const live = normalizeProbedTools(await listAllPaginated(rpc, 'tools/list', 'tools')).find((t) => t.name === toolName);
          if (live && computeToolSchemaHash({ name: live.name, description: live.description, parametersSchema: live.inputSchema }) !== pinned.pinnedHash) return { drifted: true as const };
        } catch (err) { if (!(err instanceof McpRpcError && err.code === -32601)) throw err; }
        return { drifted: false as const, res: await rpc.request('tools/call', { name: toolName, arguments: args }) };
      }, opts.pool);
      if (checked.drifted) return { ok: false, content: null, text: '', hashDrift: true, error: HASH_DRIFT_ERROR };
      rpcRes = checked.res;
    } else if (isStdio(eff)) rpcRes = await runSession(eff, timeoutMs, opts.cwd, (rpc) => rpc.request('tools/call', { name: toolName, arguments: args }), opts.pool);
    else if (isHttp(eff)) rpcRes = await callHttpMcpTool(httpOpts(eff, timeoutMs), toolName, args);
    else return { ok: false, content: null, text: '', error: `MCP server "${rec.serverId}" has no live command or URL configured.` };
    const raw = rpcRes.content ?? rpcRes, isError = Boolean(rpcRes.isError);
    const imageDataUrl = !isError ? (extractBrowserImageFrame(raw) ?? undefined) : undefined;
    return { ok: !isError, isError, content: capStructured(raw, scrub), text: capUtf8Bytes(scrub(extractText(raw))), ...(imageDataUrl ? { imageDataUrl } : {}) };
  } catch (err) {
    return { ok: false, content: null, text: '', error: capUtf8Bytes(scrub(err instanceof Error ? err.message : String(err))) };
  }
}

/** Executes `resources/read` with trust gating, DLP scrubbing, and 64 KB cap. */
export async function executeReadResource(
  rec: InternalServerRecord, uri: string, opts: McpInternalExecOptions,
): Promise<McpReadResourceResult> {
  let scrub = createScrubber(rec, opts.dlpFirewall);
  if (!isWorkspaceMcpTrusted(rec, opts)) return { ok: false, contents: null, text: '', error: `Workspace stdio MCP server "${rec.serverId}" is not trusted yet.` };
  const timeoutMs = opts.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
  try {
    const eff = await resolveRec(rec, opts);
    scrub = createScrubber(eff, opts.dlpFirewall);
    const res = isStdio(eff) ? await runSession(eff, timeoutMs, opts.cwd, (rpc) => rpc.request('resources/read', { uri }), opts.pool)
      : isHttp(eff) ? await readHttpMcpResource(httpOpts(eff, timeoutMs), uri)
        : (() => { throw new Error(`MCP server "${rec.serverId}" has no live command or URL configured.`); })();
    const raw = res.contents ?? res;
    return { ok: true, contents: capStructured(raw, scrub), text: capUtf8Bytes(scrub(extractText(raw))) };
  } catch (err) {
    return { ok: false, contents: null, text: '', error: capUtf8Bytes(scrub(err instanceof Error ? err.message : String(err))) };
  }
}

/** Executes `prompts/get` with trust gating, DLP scrubbing, and 64 KB cap. */
export async function executeGetPrompt(
  rec: InternalServerRecord, name: string, args: Record<string, string> | undefined, opts: McpInternalExecOptions,
): Promise<McpGetPromptResult> {
  let scrub = createScrubber(rec, opts.dlpFirewall);
  if (!isWorkspaceMcpTrusted(rec, opts)) return { ok: false, messages: null, text: '', error: `Workspace stdio MCP server "${rec.serverId}" is not trusted yet.` };
  const timeoutMs = opts.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
  try {
    const eff = await resolveRec(rec, opts);
    scrub = createScrubber(eff, opts.dlpFirewall);
    const res = isStdio(eff) ? await runSession(eff, timeoutMs, opts.cwd, (rpc) => rpc.request('prompts/get', { name, ...(args ? { arguments: args } : {}) }), opts.pool)
      : isHttp(eff) ? await getHttpMcpPrompt(httpOpts(eff, timeoutMs), name, args)
        : (() => { throw new Error(`MCP server "${rec.serverId}" has no live command or URL configured.`); })();
    const raw = res.messages ?? res;
    const description = typeof res.description === 'string' ? capUtf8Bytes(scrub(res.description)) : undefined;
    return { ok: true, ...(description ? { description } : {}), messages: capStructured(raw, scrub), text: capUtf8Bytes(scrub(extractText(raw))) };
  } catch (err) {
    return { ok: false, messages: null, text: '', error: capUtf8Bytes(scrub(err instanceof Error ? err.message : String(err))) };
  }
}
