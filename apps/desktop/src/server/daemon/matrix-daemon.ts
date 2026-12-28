/**
 * @fileoverview Persistent Matrix daemon lifecycle: loopback ControlPlaneServer startup,
 * `daemon.json` lock registration, detached spawning, and keep-alive accounting.
 */
import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MATRIX_VERSION } from '../../../../../packages/shared-types/src/index.ts';
import { generateSessionToken } from '../http/daemon-auth.helper.ts';
import { ControlPlaneServer } from '../http/control-plane-server.ts';
import {
  readLiveDaemonLock,
  removeDaemonLock,
  resolveDaemonLockPath,
  writeDaemonLock,
  type DaemonLockInfo,
} from './daemon-lock.ts';
import { probeDaemonHealth, stopMatrixDaemon } from './daemon-probe.helper.ts';

export { probeDaemonHealth, stopMatrixDaemon };

/** Running persistent Matrix daemon handle. */
export interface DaemonHandle {
  lock: DaemonLockInfo;
  server: ControlPlaneServer;
  hasKeepAliveWork(): boolean;
  stop(): Promise<void>;
}

/** Options for {@link startMatrixDaemon}. */
export interface StartMatrixDaemonOptions {
  port?: number;
  lockPath?: string;
  globalDbPath?: string;
  headless?: boolean;
  workspaceDir?: string | null;
  host?: string;
  version?: string;
  enableLiveHardware?: boolean;
}

/** Options for {@link ensureDaemonRunning}. */
export interface EnsureDaemonOptions {
  port?: number;
  lockPath?: string;
  globalDbPath?: string;
  spawnDetached?: boolean;
}

/** Starts the persistent Matrix daemon, binds loopback HTTP/SSE/IPC, and writes `daemon.json`. */
export async function startMatrixDaemon(opts: StartMatrixDaemonOptions = {}): Promise<DaemonHandle> {
  const resolvedLockPath = resolveDaemonLockPath(opts.lockPath);
  const existing = readLiveDaemonLock(resolvedLockPath);
  if (existing) {
    if (await probeDaemonHealth(existing)) {
      throw new Error(`Matrix daemon already running at http://${existing.host}:${existing.port} (pid=${existing.pid})`);
    }
    removeDaemonLock(resolvedLockPath, existing.pid);
  }

  const headless = opts.headless ?? true;
  const version = opts.version ?? MATRIX_VERSION;
  const startedAt = new Date().toISOString();
  const sessionToken = generateSessionToken();
  let stopPromise: Promise<void> | null = null;
  let server!: ControlPlaneServer;

  const hasKeepAliveWork = (): boolean => {
    if (headless) return true;
    const plane = server.getControlPlane();
    if (!plane) return false;
    if ((plane.turnRunner?.getActiveTurnCount() ?? 0) > 0) return true;
    if (plane.globalRegistry.automationInbox.hasEnabledSchedules()) return true;
    return plane.pool.listOpen().some((w) => w.activeTurns > 0 || w.activeSubagents > 0 || w.activeBgTasks > 0 || (w.activeSwarms ?? 0) > 0);
  };

  const stop = async (): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      try {
        removeDaemonLock(resolvedLockPath, process.pid);
      } finally {
        await server.stop();
      }
    })();
    return stopPromise;
  };

  server = new ControlPlaneServer({
    host: opts.host ?? '127.0.0.1',
    port: opts.port ?? 4173,
    authToken: sessionToken,
    workspaceDir: opts.workspaceDir ?? null,
    globalDbPath: opts.globalDbPath,
    enableLiveHardware: opts.enableLiveHardware,
    onShutdownRequested: stop,
    getDaemonStatus: () => ({ version, headless, keepAlive: hasKeepAliveWork() }),
  });

  const addr = await server.start();
  const lock: DaemonLockInfo = {
    pid: process.pid,
    host: addr.host,
    port: addr.port,
    sessionToken,
    startedAt,
    version,
  };
  try {
    writeDaemonLock(lock, resolvedLockPath);
  } catch (err) {
    await server.stop();
    throw err;
  }
  return { lock, server, hasKeepAliveWork, stop };
}

/** Returns a live healthy daemon lock, starting or spawning one if none is running. */
export async function ensureDaemonRunning(opts: EnsureDaemonOptions = {}): Promise<DaemonLockInfo> {
  const lockPath = resolveDaemonLockPath(opts.lockPath);
  const existing = readLiveDaemonLock(lockPath);
  if (existing && (await probeDaemonHealth(existing))) return existing;
  if (existing) removeDaemonLock(lockPath, existing.pid);

  if (opts.spawnDetached === false) {
    const handle = await startMatrixDaemon({
      port: opts.port,
      lockPath,
      globalDbPath: opts.globalDbPath,
      headless: true,
    });
    return handle.lock;
  }

  const entryPath = resolveDaemonEntryPath();
  const spawnArgs = entryPath.endsWith('.ts') ? ['--experimental-strip-types', entryPath] : [entryPath];
  const child = spawn(process.execPath, spawnArgs, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: {
      ...process.env,
      MATRIX_DAEMON_LOCK_PATH: lockPath,
      MATRIX_HEADLESS: 'true',
      ...(opts.port !== undefined ? { MATRIX_PORT: String(opts.port) } : {}),
      ...(opts.globalDbPath ? { MATRIX_GLOBAL_DB_PATH: opts.globalDbPath } : {}),
    },
  });
  let childExited = false;
  child.once('exit', () => { childExited = true; });
  child.unref();

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const lock = readLiveDaemonLock(lockPath);
    if (lock && (await probeDaemonHealth(lock, 500))) return lock;
    if (childExited) break;
    await sleep(100);
  }
  const finalLock = readLiveDaemonLock(lockPath);
  if (finalLock && (await probeDaemonHealth(finalLock, 500))) return finalLock;
  throw new Error(`Failed to start Matrix daemon (lockPath=${lockPath})`);
}

function resolveDaemonEntryPath(): string {
  const envEntry = process.env.MATRIX_DAEMON_ENTRY?.trim();
  if (envEntry) return resolve(envEntry);
  const selfPath = fileURLToPath(import.meta.url);
  if (selfPath.endsWith('matrix-daemon.ts') || selfPath.endsWith('matrix-daemon.mjs')) return selfPath;
  const siblingDaemon = resolve(dirname(selfPath), '..', 'daemon', 'matrix-daemon.mjs');
  return existsSync(siblingDaemon) ? siblingDaemon : selfPath;
}

const isEntrypoint = (() => {
  const arg = process.argv[1];
  if (!arg) return false;
  const resolved = resolve(arg);
  if (!/^matrix-daemon\.(ts|mjs|js)$/.test(basename(resolved))) return false;
  const realArg = (() => { try { return realpathSync(resolved); } catch { return resolved; } })();
  const selfPath = (() => { const p = fileURLToPath(import.meta.url); try { return realpathSync(p); } catch { return p; } })();
  return realArg === selfPath;
})();
if (isEntrypoint) {
  const rawPort = process.env.MATRIX_PORT;
  const parsedPort = rawPort !== undefined ? Number(rawPort) : 4173;
  startMatrixDaemon({
    port: Number.isFinite(parsedPort) && parsedPort >= 0 ? parsedPort : 4173,
    lockPath: process.env.MATRIX_DAEMON_LOCK_PATH?.trim() || undefined,
    globalDbPath: process.env.MATRIX_GLOBAL_DB_PATH?.trim() || undefined,
    workspaceDir: process.env.MATRIX_WORKSPACE_DIR?.trim() || null,
    headless: process.env.MATRIX_HEADLESS !== 'false',
  }).then((handle) => {
    const shutdown = () => { void handle.stop().finally(() => process.exit(0)); };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  }).catch((err) => { console.error(err); process.exit(1); });
}
