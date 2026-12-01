/**
 * @fileoverview Persistent stdio MCP session pool. Keeps one initialized server process alive per
 * `serverId` + workspace + config fingerprint so stateful servers (e.g. `chrome-devtools-mcp`
 * browser pages) survive across tool calls. Requests per session are serialized; idle sessions are
 * evicted; crashed sessions are respawned lazily on the next call.
 */
import { createHash } from 'node:crypto';
import type { McpRpcClient, StdioMcpSessionOptions } from './mcp-client-stdio.helper.ts';
import { openStdioMcpSession, type StdioMcpHandle } from './mcp-stdio-session.helper.ts';

export const DEFAULT_POOL_IDLE_MS = 5 * 60_000;
/** Spawn + `initialize` budget for pooled servers (first `npx` run may download packages). */
export const POOLED_INIT_TIMEOUT_MS = 30_000;
/** Per-request default for pooled `tools/call` (navigation, traces, and audits outlive the 12 s probe default). */
export const POOLED_CALL_TIMEOUT_MS = 60_000;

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

  constructor(idleMs: number = DEFAULT_POOL_IDLE_MS) { this.idleMs = idleMs; livePools.add(this); installExitHook(); }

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
      const handle = await this.ensure(e, opts);
      handle.setRequestTimeout(opts.timeoutMs ?? POOLED_CALL_TIMEOUT_MS);
      try { return await fn(handle.rpc); }
      catch (err) { if (handle.closed) this.dispose(key, e); throw err; }
    });
    e.tail = job.catch(() => undefined);
    return job.finally(() => { e.busy -= 1; if (e.busy === 0 && !e.disposed) this.armIdle(key, e); });
  }

  private async ensure(e: PoolEntry, opts: StdioMcpSessionOptions): Promise<StdioMcpHandle> {
    if (e.disposed) throw new Error(`MCP session for "${e.serverId}" was closed.`);
    if (e.handle && !e.handle.closed) return e.handle;
    e.handle = null;
    const handle = await openStdioMcpSession({ ...opts, initTimeoutMs: Math.max(opts.timeoutMs ?? 0, POOLED_INIT_TIMEOUT_MS) });
    if (e.disposed) { handle.close(); throw new Error(`MCP session for "${e.serverId}" was closed.`); }
    e.handle = handle;
    return handle;
  }

  private armIdle(key: string, e: PoolEntry): void {
    if (this.idleMs <= 0) return;
    e.idleTimer = setTimeout(() => this.dispose(key, e), this.idleMs);
    e.idleTimer.unref?.();
  }

  private dispose(key: string, e: PoolEntry): void {
    e.disposed = true;
    if (e.idleTimer) { clearTimeout(e.idleTimer); e.idleTimer = null; }
    try { e.handle?.close(); } catch { /* ignore */ }
    e.handle = null;
    if (this.entries.get(key) === e) this.entries.delete(key);
  }

  /** Closes every pooled session for one server (config change / delete). */
  closeServer(serverId: string): void { for (const [k, e] of [...this.entries]) if (e.serverId === serverId) this.dispose(k, e); }

  /** Closes all pooled sessions (workspace switch / shutdown). */
  closeAll(): void { for (const [k, e] of [...this.entries]) this.dispose(k, e); }

  /** Synchronously tree-kills all child processes; used by the `process.on('exit')` hook. */
  killAllSync(): void { for (const e of this.entries.values()) { try { e.handle?.killSync(); } catch { /* ignore */ } } }

  /** Closes all sessions and unregisters the pool from the exit hook. */
  shutdown(): void { this.closeAll(); livePools.delete(this); }
}
