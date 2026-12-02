/**
 * @fileoverview CLI command handler for `matrix daemon <start|stop|status>`.
 */
import {
  ensureDaemonRunning,
  probeDaemonHealth,
  startMatrixDaemon,
  stopMatrixDaemon,
} from '../../../desktop/src/server/daemon/matrix-daemon.ts';
import { readLiveDaemonLock, resolveDaemonLockPath } from '../../../desktop/src/server/daemon/daemon-lock.ts';
import type { CliSubcommandResult } from './models-config.cmd.ts';

/** Options for {@link runMatrixDaemonCommand}. */
export interface DaemonCommandOptions {
  lockPath?: string;
  port?: number;
  globalDbPath?: string;
  spawnDetached?: boolean;
}

const DAEMON_USAGE = 'Usage: matrix daemon <start|stop|status> [--port <N>] [--lock-path <path>] [--foreground] [--json]';

function parseDaemonFlags(args: string[]) {
  const pos: string[] = [];
  let json = false, foreground = false, port: number | undefined, lockPath: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (tok === '--json') { json = true; continue; }
    if (tok === '--foreground' || tok === '--fg') { foreground = true; continue; }
    const eq = tok.indexOf('=');
    const flag = eq > 0 ? tok.slice(0, eq) : tok;
    const inline = eq > 0 ? tok.slice(eq + 1) : undefined;
    if (flag === '--port' || flag === '--lock-path') {
      const val = inline ?? args[++i];
      if (!val) throw new Error(`Missing value for ${flag}.`);
      if (flag === '--port') {
        const n = Number(val);
        if (!Number.isInteger(n) || n < 0) throw new Error(`Invalid port "${val}".`);
        port = n;
      } else {
        lockPath = val;
      }
      continue;
    }
    pos.push(tok);
  }
  return { pos, json, foreground, port, lockPath };
}

async function fetchStatusDetails(host: string, port: number, token: string): Promise<Record<string, unknown> | null> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 1500);
  timer.unref?.();
  try {
    const res = await fetch(`http://${host}:${port}/api/daemon/status`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: ac.signal,
    });
    return res.ok ? ((await res.json()) as Record<string, unknown>) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Dispatches `matrix daemon <start|stop|status>`. */
export async function runMatrixDaemonCommand(
  args: string[],
  opts: DaemonCommandOptions = {},
): Promise<CliSubcommandResult> {
  let parsed;
  try {
    parsed = parseDaemonFlags(args);
  } catch (err: unknown) {
    return { exitCode: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err) };
  }

  const [sub] = parsed.pos;
  const json = parsed.json;
  const lockPath = resolveDaemonLockPath(parsed.lockPath ?? opts.lockPath);
  const port = parsed.port ?? opts.port;

  if (!sub || sub === '--help' || sub === '-h') {
    return { exitCode: sub ? 0 : 1, stdout: sub ? DAEMON_USAGE : '', stderr: sub ? '' : DAEMON_USAGE };
  }

  if (sub === 'status') {
    const lock = readLiveDaemonLock(lockPath);
    if (!lock) {
      const payload = { running: false, lockPath };
      return { exitCode: 0, stdout: json ? JSON.stringify(payload, null, 2) : `Matrix daemon STOPPED (${lockPath})`, stderr: '' };
    }
    const healthy = await probeDaemonHealth(lock);
    const details = healthy ? await fetchStatusDetails(lock.host, lock.port, lock.sessionToken) : null;
    const payload = {
      running: true, healthy, pid: lock.pid, host: lock.host, port: lock.port,
      startedAt: lock.startedAt, version: lock.version,
      ...(details ? { activeTurns: details.activeTurns, workspaces: details.workspaces, keepAlive: details.keepAlive } : {}),
    };
    const wsCount = Array.isArray(details?.workspaces) ? details.workspaces.length : 0;
    const text = healthy
      ? `Matrix daemon RUNNING (pid=${lock.pid}, url=http://${lock.host}:${lock.port}, workspaces=${wsCount})`
      : `Matrix daemon UNHEALTHY (pid=${lock.pid}, url=http://${lock.host}:${lock.port})`;
    return { exitCode: healthy ? 0 : 1, stdout: json ? JSON.stringify(payload, null, 2) : text, stderr: '' };
  }

  if (sub === 'start') {
    try {
      const lock = parsed.foreground
        ? (await startMatrixDaemon({ lockPath, port, globalDbPath: opts.globalDbPath, headless: true })).lock
        : await ensureDaemonRunning({ lockPath, port, globalDbPath: opts.globalDbPath, spawnDetached: opts.spawnDetached ?? true });
      const payload = { running: true, pid: lock.pid, host: lock.host, port: lock.port, startedAt: lock.startedAt, version: lock.version };
      const text = `Matrix daemon RUNNING (pid=${lock.pid}, url=http://${lock.host}:${lock.port})`;
      return { exitCode: 0, stdout: json ? JSON.stringify(payload, null, 2) : text, stderr: '' };
    } catch (err: unknown) {
      return { exitCode: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err) };
    }
  }

  if (sub === 'stop') {
    try {
      const res = await stopMatrixDaemon(lockPath);
      const text = res.stopped ? `Matrix daemon STOPPED (pid=${res.pid})` : 'Matrix daemon is not running';
      return { exitCode: 0, stdout: json ? JSON.stringify(res, null, 2) : text, stderr: '' };
    } catch (err: unknown) {
      return { exitCode: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err) };
    }
  }

  return { exitCode: 2, stdout: '', stderr: `Unknown daemon subcommand "${sub}". Expected "start", "stop", or "status".` };
}
