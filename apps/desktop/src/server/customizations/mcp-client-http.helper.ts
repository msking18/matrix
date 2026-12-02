/**
 * @fileoverview Streamable HTTP and Legacy SSE JSON-RPC MCP client with multi-line
 * SSE parsing, `Mcp-Session-Id` propagation, pagination, and clean stream teardown.
 */
import {
  DEFAULT_MCP_TIMEOUT_MS, inspectViaRpc, isRecord, MCP_INIT_PARAMS, McpRpcError,
  type McpRpcClient, type McpServerInspectResult,
} from './mcp-client-stdio.helper.ts';
import type { McpHttpSessionPool } from './mcp-http-pool.helper.ts';

export type HttpMcpTransport = 'streamable-http' | 'http' | 'sse';
export interface HttpMcpSessionOptions {
  url: string; headers?: Record<string, string>; transport?: HttpMcpTransport;
  timeoutMs?: number; fetchFn?: typeof fetch;
  httpPool?: McpHttpSessionPool; poolKey?: string; serverId?: string;
}
export interface SseEventBlock { event: string; data: string; }

/** Typed HTTP error carrying status code and `WWW-Authenticate` header for 401 OAuth recovery. */
export class McpHttpStatusError extends Error {
  readonly status: number;
  readonly wwwAuthenticate?: string;
  constructor(status: number, statusText: string, wwwAuthenticate?: string) {
    super(`MCP HTTP ${status} ${statusText}`.trim());
    this.status = status;
    if (wwwAuthenticate) this.wwwAuthenticate = wwwAuthenticate;
  }
}

/** Parses multi-line SSE `event:`/`data:` blocks delimited by blank lines (`\r?\n\r?\n`). */
export function parseSseBlocks(text: string): SseEventBlock[] {
  const blocks: SseEventBlock[] = [];
  for (const rawBlock of text.split(/\r?\n\r?\n/)) {
    if (!rawBlock.trim()) continue;
    let event = '';
    const dataLines: string[] = [];
    for (const line of rawBlock.split(/\r?\n/)) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.startsWith('data: ') ? line.slice(6) : line.slice(5));
    }
    if (dataLines.length > 0 || event) blocks.push({ event: event || 'message', data: dataLines.join('\n') });
  }
  return blocks;
}

const matchRpcMessage = (parsed: unknown, targetId: number): Record<string, unknown> | null => {
  for (const m of Array.isArray(parsed) ? parsed : [parsed]) {
    if (isRecord(m) && (m.id === targetId || (m.id === null && isRecord(m.error)))) return m;
  }
  return null;
};

/** Extracts the exact JSON-RPC message matching `targetId` from a JSON or multi-line SSE HTTP body. */
export function parseJsonRpcHttpBody(text: string, targetId: number): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { return matchRpcMessage(JSON.parse(trimmed), targetId); } catch { return null; }
  }
  for (const block of parseSseBlocks(trimmed)) {
    const payload = block.data.trim();
    if (!payload || payload === '[DONE]') continue;
    try { const matched = matchRpcMessage(JSON.parse(payload), targetId); if (matched) return matched; } catch { /* ignore */ }
  }
  return null;
}

export const unwrapRpcResult = (msg: Record<string, unknown> | null, method: string): Record<string, unknown> => {
  if (!msg) throw new Error(`MCP HTTP server returned no JSON-RPC response for ${method}`);
  if (isRecord(msg.error)) throw new McpRpcError(String(msg.error.message ?? `MCP ${method} failed`), typeof msg.error.code === 'number' ? msg.error.code : undefined);
  return isRecord(msg.result) ? msg.result : {};
};

export const applyInitMeta = (rpc: McpRpcClient, initRes: Record<string, unknown>): void => {
  if (isRecord(initRes.serverInfo)) rpc.serverInfo = initRes.serverInfo;
  if (isRecord(initRes.capabilities)) rpc.capabilities = initRes.capabilities;
  if (typeof initRes.instructions === 'string' && initRes.instructions.trim()) rpc.instructions = initRes.instructions.trim();
};

async function runStreamableHttpSession<T>(opts: HttpMcpSessionOptions, fn: (rpc: McpRpcClient) => Promise<T>): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS, deadline = Date.now() + timeoutMs, fetchImpl = opts.fetchFn ?? fetch;
  let sessionId: string | undefined, nextId = 1;
  const post = async (body: Record<string, unknown>): Promise<Response> => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`HTTP MCP session timed out after ${timeoutMs}ms`);
    const res = await fetchImpl(opts.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(opts.headers ?? {}), ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}) },
      body: JSON.stringify(body), signal: AbortSignal.timeout(remaining),
    });
    const nextSid = res.headers.get('mcp-session-id');
    if (nextSid) sessionId = nextSid;
    if (!res.ok) throw new McpHttpStatusError(res.status, res.statusText, res.headers.get('www-authenticate') ?? undefined);
    return res;
  };
  const rpc: McpRpcClient = {
    async request(method, params) {
      const id = nextId++;
      const res = await post({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
      return unwrapRpcResult(parseJsonRpcHttpBody(await res.text(), id), method);
    },
    async notify(method, params) { await (await post({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) })).text().catch(() => ''); },
  };
  applyInitMeta(rpc, await rpc.request('initialize', MCP_INIT_PARAMS));
  await rpc.notify('notifications/initialized');
  return fn(rpc);
}

async function runLegacySseSession<T>(opts: HttpMcpSessionOptions, fn: (rpc: McpRpcClient) => Promise<T>): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS, deadline = Date.now() + timeoutMs, fetchImpl = opts.fetchFn ?? fetch;
  const ac = new AbortController();
  const pending = new Map<number, { resolve: (r: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  let nextId = 1, closed = false, endpointUrl = '', reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let resolveEp!: (u: string) => void, rejectEp!: (e: Error) => void;
  const endpointReady = new Promise<string>((res, rej) => { resolveEp = res; rejectEp = rej; });
  const failAll = (err: Error): void => { rejectEp(err); for (const [id, p] of pending) { pending.delete(id); p.reject(err); } };
  const timer = setTimeout(() => { failAll(new Error(`Legacy SSE MCP session timed out after ${timeoutMs}ms`)); ac.abort(); }, timeoutMs);

  const dispatchMessage = (msg: Record<string, unknown>): void => {
    const waiter = typeof msg.id === 'number' ? pending.get(msg.id) : undefined;
    if (!waiter) return;
    pending.delete(msg.id as number);
    if (isRecord(msg.error)) waiter.reject(new McpRpcError(String(msg.error.message ?? 'MCP SSE error'), typeof msg.error.code === 'number' ? msg.error.code : undefined));
    else waiter.resolve(isRecord(msg.result) ? msg.result : {});
  };
  const handleBlock = (block: SseEventBlock): void => {
    if (block.event === 'endpoint' && block.data.trim()) {
      try { endpointUrl = new URL(block.data.trim(), opts.url).toString(); resolveEp(endpointUrl); }
      catch (err) { rejectEp(err instanceof Error ? err : new Error(String(err))); }
      return;
    }
    const payload = block.data.trim();
    if (!payload || payload === '[DONE]') return;
    try { const p: unknown = JSON.parse(payload); for (const item of Array.isArray(p) ? p : [p]) if (isRecord(item)) dispatchMessage(item); } catch { /* ignore */ }
  };

  try {
    const res = await fetchImpl(opts.url, { method: 'GET', headers: { Accept: 'text/event-stream', ...(opts.headers ?? {}) }, signal: ac.signal });
    if (!res.ok || !res.body) throw !res.ok ? new McpHttpStatusError(res.status, res.statusText, res.headers.get('www-authenticate') ?? undefined) : new Error('MCP SSE response has no readable body');
    reader = res.body.getReader();
    void (async () => {
      const dec = new TextDecoder();
      let buf = '';
      while (!closed) {
        const { done, value } = await reader!.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const parts = buf.split(/\r?\n\r?\n/);
        buf = parts.pop() ?? '';
        for (const p of parts) for (const b of parseSseBlocks(p)) handleBlock(b);
      }
      if (!closed) failAll(new Error('MCP SSE stream closed before session completed'));
    })().catch((err) => { if (!closed) failAll(err instanceof Error ? err : new Error(String(err))); });

    endpointUrl = await endpointReady;
    const postMsg = async (body: Record<string, unknown>): Promise<Response> => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`Legacy SSE MCP session timed out after ${timeoutMs}ms`);
      const postRes = await fetchImpl(endpointUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(opts.headers ?? {}) }, body: JSON.stringify(body), signal: AbortSignal.timeout(remaining) });
      if (!postRes.ok) throw new Error(`MCP SSE POST ${postRes.status} ${postRes.statusText}`.trim());
      return postRes;
    };
    const rpc: McpRpcClient = {
      async request(method, params) {
        const id = nextId++;
        const p = new Promise<Record<string, unknown>>((resolve, reject) => pending.set(id, { resolve, reject }));
        try {
          const postRes = await postMsg({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
          const direct = parseJsonRpcHttpBody(await postRes.text().catch(() => ''), id);
          if (direct) dispatchMessage(direct);
        } catch (err) { pending.delete(id); throw err; }
        return p;
      },
      async notify(method, params) { await (await postMsg({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) })).text().catch(() => ''); },
    };
    applyInitMeta(rpc, await rpc.request('initialize', MCP_INIT_PARAMS));
    await rpc.notify('notifications/initialized');
    return await fn(rpc);
  } finally {
    closed = true; clearTimeout(timer); ac.abort();
    await reader?.cancel().catch(() => undefined);
    failAll(new Error('MCP SSE session closed'));
  }
}

/** Runs an initialized HTTP MCP session using Streamable HTTP (pooled if `httpPool` provided) or Legacy SSE. */
export async function runHttpMcpSession<T>(opts: HttpMcpSessionOptions, fn: (rpc: McpRpcClient) => Promise<T>): Promise<T> {
  if (!/^https?:\/\//i.test(opts.url)) throw new Error(`Invalid MCP HTTP URL: "${opts.url}"`);
  if (opts.transport !== 'sse' && opts.httpPool && opts.serverId) {
    return opts.httpPool.run(opts.poolKey ?? 'default', opts.serverId, opts, fn);
  }
  return opts.transport === 'sse' ? runLegacySseSession(opts, fn) : runStreamableHttpSession(opts, fn);
}

export const inspectHttpMcpServer = (opts: HttpMcpSessionOptions): Promise<McpServerInspectResult> => runHttpMcpSession(opts, (rpc) => inspectViaRpc(rpc));
export const callHttpMcpTool = (opts: HttpMcpSessionOptions, name: string, args?: Record<string, unknown>): Promise<Record<string, unknown>> => runHttpMcpSession(opts, (rpc) => rpc.request('tools/call', { name, arguments: args ?? {} }));
export const readHttpMcpResource = (opts: HttpMcpSessionOptions, uri: string): Promise<Record<string, unknown>> => runHttpMcpSession(opts, (rpc) => rpc.request('resources/read', { uri }));
export const getHttpMcpPrompt = (opts: HttpMcpSessionOptions, name: string, args?: Record<string, string>): Promise<Record<string, unknown>> => runHttpMcpSession(opts, (rpc) => rpc.request('prompts/get', { name, ...(args ? { arguments: args } : {}) }));
