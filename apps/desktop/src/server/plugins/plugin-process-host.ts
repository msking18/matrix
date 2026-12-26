/**
 * @fileoverview Isolated Node child-process host for Tier 2 plugins, managing
 * scoped `#3` API tokens, JSON-RPC timeouts, and crash auto-disable.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { InstalledPluginRecord } from '../../../../../packages/shared-types/src/index.ts';
import { resolveSandboxSpawnSpec, type SandboxPolicy } from '../../../../../packages/sandbox/src/index.ts';
import { createCleanProcessEnv } from '../../../../../packages/security-vault/src/index.ts';
import type { ApiTokensStore } from '../registry/api-tokens-store.ts';
import type { PluginsStore } from '../registry/plugins-store.ts';
import { resolveContainedPluginPath } from './plugin-manifest.helper.ts';

interface PendingRpc {
  resolve: (val: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface WorkerEntry {
  record: InstalledPluginRecord;
  child: ChildProcessWithoutNullStreams;
  tokenId: string | null;
  pending: Map<number, PendingRpc>;
  nextId: number;
  stopping: boolean;
}

function resolveWorkerRunnerPath(): string {
  const envPath = process.env.MATRIX_PLUGIN_WORKER_PATH?.trim();
  if (envPath) return resolve(envPath);
  const selfDir = dirname(fileURLToPath(import.meta.url));
  const localBundled = join(selfDir, 'plugin-worker-runner.mjs');
  if (existsSync(localBundled)) return localBundled;
  const daemonBundled = join(selfDir, '..', 'daemon', 'plugin-worker-runner.mjs');
  if (existsSync(daemonBundled)) return daemonBundled;
  return join(selfDir, 'plugin-worker-runner.ts');
}

/** Spawns and supervises isolated child processes for active Tier 2 plugins. */
export class PluginProcessHost {
  private readonly apiTokens: ApiTokensStore;
  private readonly pluginsStore: PluginsStore;
  private readonly defaultTimeoutMs: number;
  private readonly workers = new Map<string, WorkerEntry>();

  constructor(opts: { apiTokensStore: ApiTokensStore; pluginsStore: PluginsStore; defaultTimeoutMs?: number }) {
    this.apiTokens = opts.apiTokensStore;
    this.pluginsStore = opts.pluginsStore;
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? 5000;
  }

  isRunning(pluginKey: string): boolean {
    return this.workers.has(pluginKey);
  }

  /** Spawns a child process for an ACTIVE Tier 2 plugin and initializes it with a scoped `#3` token. */
  async startPlugin(record: InstalledPluginRecord, apiUrl = 'http://127.0.0.1:4173', sandboxPolicy?: SandboxPolicy): Promise<void> {
    if (record.tier !== 2 || !record.enabled || record.status !== 'ACTIVE' || !record.manifest.entry) {
      throw new Error(`Plugin "${record.id}" is not an ACTIVE Tier 2 plugin`);
    }
    if (this.workers.has(record.key)) return;

    const entryPath = resolveContainedPluginPath(record.installDir, record.manifest.entry);
    const minted = record.approvedPermissions.length > 0
      ? this.apiTokens.createToken({ name: `plugin:${record.id}`, scopes: record.approvedPermissions })
      : null;

    const spawnEnv = createCleanProcessEnv(process.env);
    const workerPath = resolveWorkerRunnerPath();
    const spawnArgs = workerPath.endsWith('.ts') ? ['--experimental-strip-types', workerPath] : [workerPath];
    let child: ChildProcessWithoutNullStreams;
    if (sandboxPolicy) {
      const cmdLine = `${JSON.stringify(process.execPath)} ${spawnArgs.map((a) => JSON.stringify(a)).join(' ')}`;
      const spec = resolveSandboxSpawnSpec({ command: cmdLine, cwd: record.installDir, policy: sandboxPolicy });
      if (spec.blocked || spec.actualTier === 'FAIL_CLOSED') {
        if (minted?.record.id) this.apiTokens.revokeToken(minted.record.id);
        throw new Error(`Plugin "${record.id}" blocked by sandbox policy: ${spec.fallbackReason ?? 'no sandbox backend available'}`);
      }
      child = spawn(spec.file, spec.args, { env: spawnEnv, shell: spec.shell, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } else {
      child = spawn(process.execPath, spawnArgs, {
        env: spawnEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    }

    const entry: WorkerEntry = {
      record,
      child,
      tokenId: minted?.record.id ?? null,
      pending: new Map(),
      nextId: 1,
      stopping: false,
    };
    this.workers.set(record.key, entry);

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      try {
        const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
        if (typeof msg.id !== 'number') return;
        const p = entry.pending.get(msg.id);
        if (!p) return;
        entry.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error.message || 'Plugin RPC error'));
        else p.resolve(msg.result);
      } catch { /* ignore malformed stdout */ }
    });

    child.once('exit', (code) => {
      rl.close();
      this.workers.delete(record.key);
      if (entry.tokenId) this.apiTokens.revokeToken(entry.tokenId);
      for (const p of entry.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error(`Plugin "${record.id}" process exited (${String(code)})`));
      }
      entry.pending.clear();
      if (!entry.stopping) {
        this.pluginsStore.setStatus(record.key, false, 'ERROR', `Worker exited unexpectedly (code ${String(code)})`);
      }
    });

    try {
      await this.callPlugin(record.key, 'init', {
        entryPath,
        pluginId: record.id,
        apiUrl,
        apiToken: minted?.plaintextToken ?? '',
        permissions: record.approvedPermissions,
      });
    } catch (err) {
      await this.stopPlugin(record.key);
      throw err;
    }
  }

  /** Calls a JSON-RPC method on a running Tier 2 plugin worker with timeout enforcement. */
  async callPlugin<T = unknown>(pluginKey: string, method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    const entry = this.workers.get(pluginKey);
    if (!entry || entry.stopping) throw new Error(`Plugin worker "${pluginKey}" is not running`);
    const id = entry.nextId++;
    const ms = timeoutMs ?? this.defaultTimeoutMs;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        entry.pending.delete(id);
        reject(new Error(`Plugin "${entry.record.id}" timed out on ${method} (${ms}ms)`));
      }, ms);
      timer.unref?.();
      entry.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      entry.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  /** Gracefully stops a Tier 2 plugin worker and revokes its scoped API token. */
  async stopPlugin(pluginKey: string): Promise<void> {
    const entry = this.workers.get(pluginKey);
    if (!entry) return;
    entry.stopping = true;
    try {
      await this.callPlugin(pluginKey, 'shutdown', {}, 800).catch(() => {});
    } finally {
      if (entry.tokenId) this.apiTokens.revokeToken(entry.tokenId);
      if (!entry.child.killed) entry.child.kill();
      this.workers.delete(pluginKey);
    }
  }

  /** Stops all running Tier 2 plugin workers. */
  async stopAll(): Promise<void> {
    await Promise.allSettled([...this.workers.keys()].map((k) => this.stopPlugin(k)));
  }
}
