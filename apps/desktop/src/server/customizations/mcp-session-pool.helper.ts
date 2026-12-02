/**
 * @fileoverview Persistent stdio MCP session pool. Keeps one initialized server process alive per
 * `serverId` + workspace + config fingerprint so stateful servers survive across tool calls.
 * Captures stderr/lifecycle logs into `McpDiagnosticsService` and supports clean restarts.
 */
import { createHash } from 'node:crypto';
import type { McpRpcClient, StdioMcpSessionOptions } from './mcp-client-stdio.helper.ts';
import { openStdioMcpSession, type StdioMcpHandle } from './mcp-stdio-session.helper.ts';
import type { McpDiagnosticsService, McpLogLevel, McpLogStream } from './mcp-diagnostics.helper.ts';
import type { McpHttpSessionPool } from './mcp-http-pool.helper.ts';

export const DEFAULT_POOL_IDLE_MS = 5 * 60_000;
/** Spawn + `initialize` budget for pooled servers (first `npx` run may download packages). */
export const POOLED_INIT_TIMEOUT_MS = 30_000;
/** Per-request default for pooled `tools/call` (navigation, traces, and audits outlive the 12 s probe default). */
export const POOLED_CALL_TIMEOUT_MS = 60_000;

export interface McpSessionPoolOptions {
  poolKey?: string;
  diagnostics?: McpDiagnosticsService;
  httpPool?: McpHttpSessionPool;
  onLog?: (serverId: string, entry: { level: McpLogLevel; stream: McpLogStream; message: string }) => void;
}

interface PoolEntry {
  serverId: string; handle: StdioMcpHandle | null; tail: Promise<unknown>;
  busy: number; disposed: boolean; idleTimer: ReturnType<typeof setTimeout> | null;
}

const livePools = new Set<McpSessionPool>();
let exitHookInstalled = false;
function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => { for (const pool of livePools) pool.killAllSync(); });
}

/** Closes any pooled sessions for `serverId` across all live pools (e.g. toggling headless mode). */
export function closeServerInAllPools(serverId: string): void {
  for (const pool of livePools) pool.closeServer(serverId);
}

/** Pool of long-lived stdio MCP sessions keyed by server identity (secrets are hashed, never stored in keys). */
export class McpSessionPool {
  private readonly entries = new Map<string, PoolEntry>();
  private readonly idleMs: number;
  private readonly poolKey: string;
  private readonly diagnostics?: McpDiagnosticsService;
  private readonly httpPool?: McpHttpSessionPool;
  private readonly onLog?: McpSessionPoolOptions['onLog'];

  constructor(idleMs: number = DEFAULT_POOL_IDLE_MS, options: McpSessionPoolOptions = {}) {
    this.idleMs = idleMs;
    this.poolKey = options.poolKey?.trim() || 'workspace';
    this.diagnostics = options.diagnostics;
    this.httpPool = options.httpPool;
    this.onLog = options.onLog;
    livePools.add(this);
    installExitHook();
  }

  /** Number of tracked sessions (live or spawning). */
  get size(): number { return this.entries.size; }

  static keyFor(serverId: string, opts: StdioMcpSessionOptions): string {
    const env = Object.entries(opts.env ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const fp = createHash('sha256').update(JSON.stringify([opts.command, opts.args ?? [], env])).digest('hex').slice(0, 16);
    return `${serverId}\u0000${opts.cwd ?? ''}\u0000${fp}`;
  }

  /** Runs `fn` against the pooled session for `serverId`, spawning it on first use or after a crash. */
  run<T>(serverId: string, opts: StdioMcpSessionOptions, fn: (rpc: McpRpcClient) => Promise<T>): Promise<T> {
    const key = McpSessionPool.keyFor(serverId, opts);
    livePools.add(this);
    let entry = this.entries.get(key);
    if (!entry) { entry = { serverId, handle: null, tail: Promise.resolve(), busy: 0, disposed: false, idleTimer: null }; this.entries.set(key, entry); }
    const e = entry;
    if (e.idleTimer) { clearTimeout(e.idleTimer); e.idleTimer = null; }
    e.busy += 1;
    const job = e.tail.then(async () => {
      const handle = await this.ensure(key, e, opts);
      handle.setRequestTimeout(opts.timeoutMs ?? POOLED_CALL_TIMEOUT_MS);
      try { return await fn(handle.rpc); }
      catch (err) {
        if (handle.closed) this.dispose(key, e, false);
        throw err;
      }
    });
    e.tail = job.catch(() => undefined);
    return job.finally(() => { e.busy -= 1; if (e.busy === 0 && !e.disposed) this.armIdle(key, e); });
  }

  private async ensure(key: string, e: PoolEntry, opts: StdioMcpSessionOptions): Promise<StdioMcpHandle> {
    if (e.disposed) throw new Error(`MCP session for "${e.serverId}" was closed.`);
    if (e.handle && !e.handle.closed) return e.handle;
    e.handle = null;
    try {
      const handle = await openStdioMcpSession({
        ...opts,
        initTimeoutMs: Math.max(opts.timeoutMs ?? 0, POOLED_INIT_TIMEOUT_MS),
        onStderrLine: (line) => {
          opts.onStderrLine?.(line);
          this.onLog?.(e.serverId, { level: 'warn', stream: 'stderr', message: line });
          this.diagnostics?.appendLog(this.poolKey, e.serverId, { level: 'warn', stream: 'stderr', message: line });
        },
        onExit: (code) => {
          opts.onExit?.(code);
          if (!e.disposed) {
            const msg = `MCP stdio exited (${code ?? 'null'})`;
            this.diagnostics?.appendLog(this.poolKey, e.serverId, { level: code === 0 ? 'info' : 'error', stream: 'lifecycle', message: msg });
            this.diagnostics?.recordStatus(this.poolKey, e.serverId, { status: code === 0 ? 'stopped' : 'error', ...(code !== 0 ? { lastError: msg } : {}), pid: null });
            this.dispose(key, e, false);
          }
        },
      });
      if (e.disposed) { handle.close(); throw new Error(`MCP session for "${e.serverId}" was closed.`); }
      e.handle = handle;
      this.diagnostics?.recordStatus(this.poolKey, e.serverId, { status: 'connected', pid: handle.pid ?? null, lastError: null });
      return handle;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.diagnostics?.appendLog(this.poolKey, e.serverId, { level: 'error', stream: 'lifecycle', message: msg });
      this.diagnostics?.recordStatus(this.poolKey, e.serverId, { status: 'error', lastError: msg, pid: null });
      throw err;
    }
  }

  private armIdle(key: string, e: PoolEntry): void {
    if (this.idleMs <= 0) return;
    e.idleTimer = setTimeout(() => this.dispose(key, e), this.idleMs);
    e.idleTimer.unref?.();
  }

  private dispose(key: string, e: PoolEntry, recordStopped = true): void {
    const hadHandle = Boolean(e.handle);
    e.disposed = true;
    if (e.idleTimer) { clearTimeout(e.idleTimer); e.idleTimer = null; }
    try { e.handle?.close(); } catch { /* ignore */ }
    e.handle = null;
    if (this.entries.get(key) === e) this.entries.delete(key);
    if (recordStopped && hadHandle) {
      this.diagnostics?.recordStatus(this.poolKey, e.serverId, { status: 'stopped', pid: null });
    }
  }

  /** Closes every pooled session for one server (config change / delete). */
  closeServer(serverId: string): void { for (const [k, e] of [...this.entries]) if (e.serverId === serverId) this.dispose(k, e); }

  /** Closes both stdio and optional HTTP pooled sessions for `serverId` cleanly. */
  async restartServer(serverId: string, httpPool?: McpHttpSessionPool): Promise<void> {
    this.closeServer(serverId);
    const hp = httpPool ?? this.httpPool;
    if (hp) await hp.closeServer(this.poolKey, serverId);
    this.diagnostics?.appendLog(this.poolKey, serverId, { level: 'info', stream: 'lifecycle', message: 'MCP server restarted.' });
    this.diagnostics?.recordStatus(this.poolKey, serverId, { status: 'stopped', pid: null, sessionId: null });
  }

  /** Closes all pooled sessions (workspace switch / shutdown). */
  closeAll(): void { for (const [k, e] of [...this.entries]) this.dispose(k, e); }

  /** Synchronously tree-kills all child processes; used by the `process.on('exit')` hook. */
  killAllSync(): void { for (const e of this.entries.values()) { try { e.handle?.killSync(); } catch { /* ignore */ } } }

  /** Closes all sessions and unregisters the pool from the exit hook. */
  shutdown(): void { this.closeAll(); livePools.delete(this); }
}
