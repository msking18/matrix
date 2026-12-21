/**
 * @fileoverview Warm per-session Tier-2 container manager reusing a single hardened
 * Docker/Podman container per `(runtime, workspace, networkMode, image)` via
 * `exec`, cutting per-command overhead from ~700ms to ~40ms while guaranteeing
 * cleanup on exit or server shutdown (MX-133).
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { SandboxPolicy } from '../sandbox-policy.types.ts';
import { buildHardenedContainerArgs, DEFAULT_CONTAINER_IMAGE, type ContainerRuntime } from './container.backend.ts';

export interface SessionContainerEntry {
  key: string;
  runtime: ContainerRuntime;
  containerName: string;
  cwd: string;
  startedAt: number;
}

const activeSessions = new Map<string, SessionContainerEntry>();
let exitHookRegistered = false;

function registerExitHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once('exit', () => {
    stopAllSessionContainers(true);
  });
}

function buildSessionKey(runtime: ContainerRuntime, cwd: string, networkMode: string, image: string): string {
  return `${runtime}:${cwd}:${networkMode}:${image}`;
}

function buildContainerName(key: string): string {
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 12);
  return `matrix-sbx-${hash}`;
}

function isContainerRunning(
  runtime: ContainerRuntime,
  containerName: string,
  execSync: typeof spawnSync,
): boolean {
  try {
    const res = execSync(runtime, ['inspect', '-f', '{{.State.Running}}', containerName], {
      timeout: 2500,
      encoding: 'utf8',
      windowsHide: true,
    });
    return !res.error && res.status === 0 && String(res.stdout ?? '').trim() === 'true';
  } catch {
    return false;
  }
}

/**
 * Ensures a warm detached Tier-2 container is running for the given workspace and policy.
 * Reuses the existing container across commands when alive; otherwise creates a fresh one.
 */
export function ensureSessionContainer(opts: {
  runtime: ContainerRuntime;
  cwd: string;
  scratchPath: string;
  policy: SandboxPolicy;
  containerImage?: string;
  pathExists?: (targetPath: string) => boolean;
  spawnSyncFn?: typeof spawnSync;
}): { ok: true; containerName: string; key: string; reused: boolean } | { ok: false; error: string } {
  const image = opts.containerImage ?? DEFAULT_CONTAINER_IMAGE;
  const key = buildSessionKey(opts.runtime, opts.cwd, opts.policy.networkMode, image);
  const execSync = opts.spawnSyncFn ?? spawnSync;

  const existing = activeSessions.get(key);
  if (existing && isContainerRunning(existing.runtime, existing.containerName, execSync)) {
    return { ok: true, containerName: existing.containerName, key, reused: true };
  }
  if (existing) {
    activeSessions.delete(key);
  }

  const containerName = buildContainerName(key);
  const baseArgs = buildHardenedContainerArgs({
    cwd: opts.cwd,
    scratchPath: opts.scratchPath,
    policy: opts.policy,
    containerImage: image,
    pathExists: opts.pathExists,
  });
  // Convert `run ...` -> `run -d --name <containerName> ... sleep infinity`.
  const args = ['run', '-d', '--name', containerName, ...baseArgs.slice(1), 'sleep', 'infinity'];

  try {
    const res = execSync(opts.runtime, args, {
      timeout: 30_000,
      encoding: 'utf8',
      windowsHide: true,
    });
    if (res.error || res.status !== 0) {
      const errText = String(res.stderr || res.stdout || res.error?.message || '').trim();
      // If a stale container with the same deterministic name exists, check if it's already running.
      if (isContainerRunning(opts.runtime, containerName, execSync)) {
        const entry: SessionContainerEntry = { key, runtime: opts.runtime, containerName, cwd: opts.cwd, startedAt: Date.now() };
        activeSessions.set(key, entry);
        registerExitHook();
        return { ok: true, containerName, key, reused: true };
      }
      return { ok: false, error: errText || `Failed to start ${opts.runtime} session container.` };
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  const entry: SessionContainerEntry = { key, runtime: opts.runtime, containerName, cwd: opts.cwd, startedAt: Date.now() };
  activeSessions.set(key, entry);
  registerExitHook();
  return { ok: true, containerName, key, reused: false };
}

/** Builds `<runtime> exec` arguments to run `command` inside a warm session container. */
export function buildSessionExecArgs(containerName: string, command: string): string[] {
  return ['exec', '-w', '/workspace', containerName, 'sh', '-c', command];
}

/** Removes a single managed session container by key. */
export function stopSessionContainer(key: string, sync = false, spawnSyncFn?: typeof spawnSync): boolean {
  const entry = activeSessions.get(key);
  if (!entry) return false;
  activeSessions.delete(key);
  removeContainer(entry.runtime, entry.containerName, sync, spawnSyncFn);
  return true;
}

/** Removes all managed session containers tracked by this process. */
export function stopAllSessionContainers(sync = false, spawnSyncFn?: typeof spawnSync): number {
  const entries = [...activeSessions.values()];
  activeSessions.clear();
  for (const entry of entries) {
    removeContainer(entry.runtime, entry.containerName, sync, spawnSyncFn);
  }
  return entries.length;
}

/** Returns snapshots of currently tracked warm session containers. */
export function listActiveSessionContainers(): SessionContainerEntry[] {
  return [...activeSessions.values()].map((e) => ({ ...e }));
}

function removeContainer(
  runtime: ContainerRuntime,
  containerName: string,
  sync: boolean,
  spawnSyncFn?: typeof spawnSync,
): void {
  const args = ['rm', '-f', containerName];
  try {
    if (sync || spawnSyncFn) {
      (spawnSyncFn ?? spawnSync)(runtime, args, { timeout: 5000, stdio: 'ignore', windowsHide: true });
    } else {
      const proc = spawn(runtime, args, { stdio: 'ignore', detached: true, windowsHide: true });
      proc.on('error', () => {});
      proc.unref?.();
    }
  } catch { /* best-effort cleanup */ }
}
