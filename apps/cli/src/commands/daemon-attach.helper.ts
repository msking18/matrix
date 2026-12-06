/**
 * @fileoverview Daemon auto-attachment helper for CLI commands with `--standalone` fallback.
 */
import { resolve } from 'node:path';
import { MatrixClient } from '../../../../packages/sdk/src/index.ts';
import { readLiveDaemonLock, resolveDaemonLockPath } from '../../../desktop/src/server/daemon/daemon-lock.ts';
import { probeDaemonHealth } from '../../../desktop/src/server/daemon/daemon-probe.helper.ts';

export interface AttachedDaemonContext {
  client: MatrixClient;
  workspaceId: string | null;
}

/**
 * Attempts to attach to a running Matrix daemon unless `standalone` is true.
 * Returns `null` when standalone or no healthy daemon is reachable.
 */
export async function tryAttachToDaemon(opts: {
  cwd: string;
  standalone?: boolean;
  lockPath?: string;
  env?: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
}): Promise<AttachedDaemonContext | null> {
  if (opts.standalone) return null;
  const env = opts.env ?? process.env;
  let client: MatrixClient | null = null;

  const envUrl = env.MATRIX_DAEMON_URL?.trim();
  const envTok = env.MATRIX_API_TOKEN?.trim();
  if (envUrl && envTok) {
    client = new MatrixClient({ baseUrl: envUrl, token: envTok, fetchFn: opts.fetchFn });
  } else {
    const lock = readLiveDaemonLock(resolveDaemonLockPath(opts.lockPath ?? env.MATRIX_DAEMON_LOCK_PATH));
    if (!lock) return null;
    if (!(await probeDaemonHealth(lock, 400))) return null;
    client = new MatrixClient({ baseUrl: `http://${lock.host}:${lock.port}`, token: lock.sessionToken, fetchFn: opts.fetchFn });
  }

  try {
    const ws = await client.listWorkspaces();
    const targetDir = resolve(opts.cwd);
    const match = (dir: unknown) => {
      if (typeof dir !== 'string') return false;
      return process.platform === 'win32' ? dir.toLowerCase() === targetDir.toLowerCase() : dir === targetDir;
    };
    const found = [...ws.open, ...ws.registered.active].find((w) => match(w.workspaceDir));
    const workspaceId = found && typeof found.workspaceId === 'string' ? found.workspaceId : null;
    return { client, workspaceId };
  } catch {
    return null;
  }
}
