/**
 * @fileoverview Loopback HTTP health probing and graceful shutdown client helpers for the Matrix daemon.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import {
  isDaemonProcessAlive,
  readDaemonLock,
  readLiveDaemonLock,
  removeDaemonLock,
  resolveDaemonLockPath,
  type DaemonLockInfo,
} from './daemon-lock.ts';

/** Returns `true` if `host` is a strict loopback address (`127.0.0.1` or `localhost`). */
export function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost';
}

/** Probes `/api/health` on the daemon described by `lock` and verifies its PID. */
export async function probeDaemonHealth(lock: DaemonLockInfo, timeoutMs = 1500): Promise<boolean> {
  if (!isLoopbackHost(lock.host) || !Number.isInteger(lock.port) || lock.port <= 0) return false;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(`http://${lock.host}:${lock.port}/api/health`, { signal: ac.signal });
    if (!res.ok) return false;
    const body = (await res.json()) as { ok?: unknown; pid?: unknown };
    return body?.ok === true && body?.pid === lock.pid;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Gracefully stops the running Matrix daemon via authenticated `POST /api/daemon/shutdown`. */
export async function stopMatrixDaemon(lockPath?: string): Promise<{ stopped: boolean; pid?: number }> {
  const targetLockPath = resolveDaemonLockPath(lockPath);
  const lock = readLiveDaemonLock(targetLockPath);
  if (!lock) return { stopped: false };
  if (!isLoopbackHost(lock.host)) throw new Error(`Refusing non-loopback daemon host "${lock.host}"`);

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 3_000);
  timer.unref?.();
  try {
    await fetch(`http://${lock.host}:${lock.port}/api/daemon/shutdown`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${lock.sessionToken}` },
      signal: ac.signal,
    });
  } catch {
    /* fallback to liveness polling / SIGTERM below */
  } finally {
    clearTimeout(timer);
  }

  const isStopped = () => (lock.pid === process.pid ? !readDaemonLock(targetLockPath) : !isDaemonProcessAlive(lock.pid));
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    if (isStopped()) {
      removeDaemonLock(targetLockPath, lock.pid);
      return { stopped: true, pid: lock.pid };
    }
    await sleep(50);
  }

  if (lock.pid !== process.pid && isDaemonProcessAlive(lock.pid)) {
    try { process.kill(lock.pid, 'SIGTERM'); } catch { /* ignore */ }
    const killDeadline = Date.now() + 1_500;
    while (Date.now() < killDeadline && isDaemonProcessAlive(lock.pid)) await sleep(50);
  }
  const stopped = isStopped();
  if (stopped) removeDaemonLock(targetLockPath, lock.pid);
  return { stopped, pid: lock.pid };
}
