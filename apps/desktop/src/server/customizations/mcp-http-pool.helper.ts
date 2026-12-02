/**
 * @fileoverview Persistent Streamable HTTP MCP session pool caching `Mcp-Session-Id`
 * and init metadata keyed by `${poolKey}::${serverId}`, with concurrent initialize
 * deduplication, single-retry HTTP 404 expiry recovery, and `DELETE` teardown.
 */
import { createHash } from 'node:crypto';
import { DEFAULT_MCP_TIMEOUT_MS, isRecord, MCP_INIT_PARAMS, type McpRpcClient } from './mcp-client-stdio.helper.ts';
import { McpHttpStatusError, parseJsonRpcHttpBody, unwrapRpcResult } from './mcp-client-http.helper.ts';
import type { McpDiagnosticsService } from './mcp-diagnostics.helper.ts';

export interface HttpPoolSessionOptions { url: string; headers?: Record<string, string>; timeoutMs?: number; fetchFn?: typeof fetch; }
export interface McpHttpPoolOptions { diagnostics?: McpDiagnosticsService; }

interface HttpPoolEntry {
  key: string; poolKey: string; serverId: string; url: string; headers?: Record<string, string>;
  fingerprint: string; fetchFn?: typeof fetch; sessionId?: string;
  serverInfo?: Record<string, unknown>; capabilities?: Record<string, unknown>; instructions?: string;
  initialized: boolean; initPromise: Promise<void> | null; nextId: number; disposed: boolean;
}

const poolEntryKey = (poolKey: string, serverId: string): string => `${poolKey}::${serverId}`;
const configFingerprint = (url: string, headers?: Record<string, string>): string => {
  const sorted = Object.entries(headers ?? {}).filter(([k]) => k.toLowerCase() !== 'authorization').sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash('sha256').update(JSON.stringify([url, sorted])).digest('hex').slice(0, 16);
};

/** Persistent pool for Streamable HTTP MCP sessions across tool/inspect/resource/prompt calls. */
export class McpHttpSessionPool {
  private readonly entries = new Map<string, HttpPoolEntry>();
  private readonly diagnostics?: McpDiagnosticsService;

  constructor(options: McpHttpPoolOptions = {}) { this.diagnostics = options.diagnostics; }
  get size(): number { return this.entries.size; }

  /** Returns cached session info for `(poolKey, serverId)`, if present. */
  getSessionInfo(poolKey: string, serverId: string): { sessionId?: string; initialized: boolean } | undefined {
    const e = this.entries.get(poolEntryKey(poolKey, serverId));
    return e ? { sessionId: e.sessionId, initialized: e.initialized } : undefined;
  }

  /** Runs `fn` against a persistent Streamable HTTP session, initializing lazily and recovering once from HTTP 404. */
  async run<T>(poolKey: string, serverId: string, opts: HttpPoolSessionOptions, fn: (rpc: McpRpcClient) => Promise<T>): Promise<T> {
    const key = poolEntryKey(poolKey, serverId), fp = configFingerprint(opts.url, opts.headers);
    let entry = this.entries.get(key);
    if (entry && entry.fingerprint !== fp) { await this.closeEntry(key, entry); entry = undefined; }
    if (!entry) {
      entry = { key, poolKey, serverId, url: opts.url, headers: opts.headers, fingerprint: fp, fetchFn: opts.fetchFn, initialized: false, initPromise: null, nextId: 1, disposed: false };
      this.entries.set(key, entry);
    } else { entry.fetchFn = opts.fetchFn ?? entry.fetchFn; entry.headers = opts.headers; }

    const timeoutMs = opts.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
    await this.ensureSession(entry, timeoutMs);
    const rpc: McpRpcClient = {
      get serverInfo() { return entry!.serverInfo; },
      get capabilities() { return entry!.capabilities; },
      get instructions() { return entry!.instructions; },
      request: async (method, params) => {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          await this.ensureSession(entry!, timeoutMs);
          const usedSid = entry!.sessionId, id = entry!.nextId++;
          const res = await this.postRaw(entry!, { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) }, timeoutMs);
          if (res.status === 404 && attempt === 0) {
            await res.text().catch(() => '');
            this.diagnostics?.appendLog(poolKey, serverId, { level: 'warn', stream: 'lifecycle', message: 'HTTP 404 session expired; re-initializing once.' });
            if (entry!.sessionId === usedSid) { entry!.sessionId = undefined; entry!.initialized = false; }
            continue;
          }
          if (!res.ok) throw await this.buildHttpError(res);
          const nextSid = res.headers.get('mcp-session-id');
          if (nextSid) entry!.sessionId = nextSid;
          return unwrapRpcResult(parseJsonRpcHttpBody(await res.text(), id), method);
        }
        throw new Error(`MCP HTTP 404 session expired after re-initialization for "${serverId}".`);
      },
      notify: async (method, params) => {
        await this.ensureSession(entry!, timeoutMs);
        await (await this.postRaw(entry!, { jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }, timeoutMs)).text().catch(() => '');
      },
    };
    try { return await fn(rpc); } catch (err) { if (!entry.disposed) this.recordFailure(entry, err); throw err; }
  }

  private recordFailure(entry: HttpPoolEntry, err: unknown, clearSid = false): void {
    const msg = err instanceof Error ? err.message : String(err);
    const status = /\b401\b|unauthorized/i.test(msg) ? 'auth_required' : 'error';
    this.diagnostics?.appendLog(entry.poolKey, entry.serverId, { level: 'error', stream: 'protocol', message: msg });
    this.diagnostics?.recordStatus(entry.poolKey, entry.serverId, { status, lastError: msg, ...(clearSid ? { sessionId: null } : {}) });
  }

  private async ensureSession(entry: HttpPoolEntry, timeoutMs: number): Promise<void> {
    if (entry.disposed) throw new Error(`MCP HTTP session for "${entry.serverId}" was closed.`);
    if (entry.initialized) return;
    if (entry.initPromise) { await entry.initPromise; return; }
    entry.initPromise = (async () => {
      const deadline = Date.now() + timeoutMs, id = entry.nextId++;
      const res = await this.postRaw(entry, { jsonrpc: '2.0', id, method: 'initialize', params: MCP_INIT_PARAMS }, timeoutMs);
      if (!res.ok) throw await this.buildHttpError(res);
      const nextSid = res.headers.get('mcp-session-id');
      if (entry.disposed) {
        await res.text().catch(() => '');
        if (nextSid) await this.sendDelete(entry, nextSid);
        throw new Error('MCP HTTP session disposed during initialize');
      }
      if (nextSid) entry.sessionId = nextSid;
      const initRes = unwrapRpcResult(parseJsonRpcHttpBody(await res.text(), id), 'initialize');
      entry.serverInfo = isRecord(initRes.serverInfo) ? initRes.serverInfo : undefined;
      entry.capabilities = isRecord(initRes.capabilities) ? initRes.capabilities : undefined;
      entry.instructions = typeof initRes.instructions === 'string' && initRes.instructions.trim() ? initRes.instructions.trim() : undefined;
      const nRes = await this.postRaw(entry, { jsonrpc: '2.0', method: 'notifications/initialized' }, Math.max(1000, deadline - Date.now()));
      await nRes.text().catch(() => '');
      if (entry.disposed) {
        const sid = entry.sessionId;
        entry.sessionId = undefined;
        if (sid) await this.sendDelete(entry, sid);
        throw new Error('MCP HTTP session disposed during initialize');
      }
      entry.initialized = true;
      this.diagnostics?.recordStatus(entry.poolKey, entry.serverId, { status: 'connected', sessionId: entry.sessionId ?? null, lastError: null });
    })();
    try { await entry.initPromise; } catch (err) {
      if (!entry.initialized && this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
      if (!entry.disposed) this.recordFailure(entry, err, true);
      throw err;
    } finally { entry.initPromise = null; }
  }

  private postRaw(entry: HttpPoolEntry, body: Record<string, unknown>, timeoutMs: number): Promise<Response> {
    const fetchImpl = entry.fetchFn ?? fetch;
    return fetchImpl(entry.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(entry.headers ?? {}), ...(entry.sessionId ? { 'Mcp-Session-Id': entry.sessionId } : {}) },
      body: JSON.stringify(body), signal: AbortSignal.timeout(Math.max(500, timeoutMs)),
    });
  }

  private async buildHttpError(res: Response): Promise<Error> {
    await res.text().catch(() => '');
    return new McpHttpStatusError(res.status, res.statusText, res.headers.get('www-authenticate') ?? undefined);
  }

  private async sendDelete(entry: HttpPoolEntry, sid: string): Promise<void> {
    const fetchImpl = entry.fetchFn ?? fetch;
    try {
      await fetchImpl(entry.url, { method: 'DELETE', headers: { ...(entry.headers ?? {}), 'Mcp-Session-Id': sid }, signal: AbortSignal.timeout(3_000) }).then((r) => r.text().catch(() => ''));
    } catch { /* ignore teardown DELETE errors */ }
  }

  private async closeEntry(key: string, entry: HttpPoolEntry): Promise<void> {
    entry.disposed = true;
    if (this.entries.get(key) === entry) this.entries.delete(key);
    const sid = entry.sessionId;
    entry.sessionId = undefined; entry.initialized = false;
    if (sid) await this.sendDelete(entry, sid);
    this.diagnostics?.recordStatus(entry.poolKey, entry.serverId, { status: 'stopped', sessionId: null });
  }

  /** Closes the cached HTTP session for `(poolKey, serverId)` and sends HTTP `DELETE`. */
  async closeServer(poolKey: string, serverId: string): Promise<void> {
    const key = poolEntryKey(poolKey, serverId), entry = this.entries.get(key);
    if (entry) await this.closeEntry(key, entry);
  }

  /** Closes all cached HTTP sessions for `serverId` across every poolKey. */
  async closeAllForServer(serverId: string): Promise<void> {
    await Promise.allSettled([...this.entries.entries()].filter(([, e]) => e.serverId === serverId).map(([k, e]) => this.closeEntry(k, e)));
  }

  /** Disposes every cached HTTP session and sends HTTP `DELETE` for each active `Mcp-Session-Id`. */
  async dispose(): Promise<void> {
    await Promise.allSettled([...this.entries.entries()].map(([k, e]) => this.closeEntry(k, e)));
  }
}

export { McpHttpSessionPool as McpSessionHttpPool };
