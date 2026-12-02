/**
 * @fileoverview ACL-hardened `daemon.json` lockfile management for the persistent Matrix daemon.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

/** Runtime discovery metadata stored in `~/.matrix/daemon.json`. */
export interface DaemonLockInfo {
  pid: number;
  host: string;
  port: number;
  sessionToken: string;
  startedAt: string;
  version: string;
}

/** Resolves the lockfile path, defaulting to `~/.matrix/daemon.json`. */
export function resolveDaemonLockPath(overridePath?: string): string {
  const candidate = overridePath?.trim() || process.env.MATRIX_DAEMON_LOCK_PATH?.trim();
  return candidate ? resolve(candidate) : join(homedir(), '.matrix', 'daemon.json');
}

function hardenLockPermissions(targetPath: string): void {
  if (process.platform === 'win32') {
    const username = process.env.USERNAME?.trim();
    if (!username) return;
    try {
      execFileSync('icacls', [targetPath, '/inheritance:r', '/grant:r', `${username}:(F)`], {
        windowsHide: true,
        timeout: 2000,
        stdio: 'ignore',
      });
    } catch {
      /* best-effort Windows ACL hardening */
    }
    return;
  }
  chmodSync(targetPath, 0o600);
}

/** Writes the daemon lockfile atomically and applies owner-only permissions. */
export function writeDaemonLock(info: DaemonLockInfo, lockPath?: string): string {
  const targetPath = resolveDaemonLockPath(lockPath);
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.tmp`;
  const payload = `${JSON.stringify(info, null, 2)}\n`;

  writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, targetPath);
  hardenLockPermissions(targetPath);
  return targetPath;
}

function isValidLockInfo(value: unknown): value is DaemonLockInfo {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.pid === 'number' && Number.isInteger(v.pid) && v.pid > 0 &&
    typeof v.host === 'string' && v.host.length > 0 &&
    typeof v.port === 'number' && Number.isInteger(v.port) && v.port > 0 &&
    typeof v.sessionToken === 'string' && v.sessionToken.length > 0 &&
    typeof v.startedAt === 'string' &&
    typeof v.version === 'string'
  );
}

/** Reads and validates the daemon lockfile without checking PID liveness. */
export function readDaemonLock(lockPath?: string): DaemonLockInfo | null {
  const targetPath = resolveDaemonLockPath(lockPath);
  if (!existsSync(targetPath)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(targetPath, 'utf8'));
    return isValidLockInfo(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Removes the daemon lockfile, optionally guarding against removing another PID's lock. */
export function removeDaemonLock(lockPath?: string, expectedPid?: number): boolean {
  const targetPath = resolveDaemonLockPath(lockPath);
  if (!existsSync(targetPath)) return false;
  if (expectedPid !== undefined) {
    const current = readDaemonLock(targetPath);
    if (!current || current.pid !== expectedPid) return false;
  }
  try {
    rmSync(targetPath, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** Checks whether the OS process for `pid` is currently alive via signal `0`. */
export function isDaemonProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

/** Reads the daemon lockfile and purges it if the recorded PID is no longer alive. */
export function readLiveDaemonLock(lockPath?: string): DaemonLockInfo | null {
  const targetPath = resolveDaemonLockPath(lockPath);
  const info = readDaemonLock(targetPath);
  if (!info) return null;
  if (!isDaemonProcessAlive(info.pid)) {
    removeDaemonLock(targetPath, info.pid);
    return null;
  }
  return info;
}
