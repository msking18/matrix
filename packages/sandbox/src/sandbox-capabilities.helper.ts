/**
 * @fileoverview Sync & non-blocking async host sandbox capability probing with
 * a 10-second TTL cache for Docker, Podman, Linux `bwrap`, macOS `sandbox-exec`,
 * and Windows WSL2 `bwrap` (MX-133).
 */
import { execFile, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

export interface SandboxCapabilities {
  platform: NodeJS.Platform;
  hasDocker: boolean;
  hasPodman: boolean;
  hasBwrap: boolean;
  bwrapUserNsOk: boolean;
  hasSandboxExec: boolean;
  hasWslBwrap: boolean;
}

const CAPS_CACHE_TTL_MS = 10_000;
let cachedCaps: SandboxCapabilities | null = null;
let cachedCapsAt = 0;
let inflightProbe: Promise<SandboxCapabilities> | null = null;

/** Clears the cached sandbox capabilities snapshot so the next probe re-checks host runtimes. */
export function clearSandboxCapabilitiesCache(): void {
  cachedCaps = null;
  cachedCapsAt = 0;
}

function defaultProbeBinary(bin: string, args: string[]): boolean {
  try {
    const res = spawnSync(bin, args, { timeout: 3000, stdio: 'ignore', windowsHide: true });
    return !res.error && res.status === 0;
  } catch {
    return false;
  }
}

function asyncProbeBinary(bin: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      execFile(bin, args, { timeout: 2500, windowsHide: true }, (err) => {
        resolve(!err);
      });
    } catch {
      resolve(false);
    }
  });
}

/** Runs non-blocking parallel host probes for Docker, Podman, bwrap, Seatbelt, and WSL2 bwrap. */
export function probeSandboxCapabilitiesAsync(): Promise<SandboxCapabilities> {
  if (inflightProbe) return inflightProbe;
  inflightProbe = (async () => {
    try {
      const [hasDocker, hasPodman, hasBwrap, hasWslBwrap] = await Promise.all([
        asyncProbeBinary('docker', ['info']),
        asyncProbeBinary('podman', ['info']),
        process.platform === 'linux' ? asyncProbeBinary('bwrap', ['--version']) : Promise.resolve(false),
        process.platform === 'win32' ? asyncProbeBinary('wsl', ['--', 'bwrap', '--version']) : Promise.resolve(false),
      ]);
      const bwrapUserNsOk = hasBwrap
        ? await asyncProbeBinary('bwrap', ['--unshare-user', '--ro-bind', '/usr', '/usr', 'true'])
        : false;
      const caps: SandboxCapabilities = {
        platform: process.platform,
        hasDocker,
        hasPodman,
        hasBwrap,
        bwrapUserNsOk,
        hasSandboxExec: process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec'),
        hasWslBwrap,
      };
      cachedCaps = caps;
      cachedCapsAt = Date.now();
      return caps;
    } finally {
      inflightProbe = null;
    }
  })();
  return inflightProbe;
}

/** Returns cached sandbox capabilities immediately without blocking, refreshing asynchronously if stale. */
export function getCachedSandboxCapabilities(opts?: { triggerBackgroundRefresh?: boolean }): SandboxCapabilities | null {
  const isStale = !cachedCaps || Date.now() - cachedCapsAt >= CAPS_CACHE_TTL_MS;
  if (isStale && opts?.triggerBackgroundRefresh !== false) {
    void probeSandboxCapabilitiesAsync();
  }
  return cachedCaps;
}

/** Probes host availability of Docker, Podman, Linux `bwrap` (+ user-ns), macOS `sandbox-exec`, and WSL2 `bwrap`. */
export function probeSandboxCapabilities(
  runner?: (bin: string, args: string[]) => boolean,
  opts?: { forceRefresh?: boolean },
): SandboxCapabilities {
  if (!runner && !opts?.forceRefresh && cachedCaps && Date.now() - cachedCapsAt < CAPS_CACHE_TTL_MS) {
    return cachedCaps;
  }
  const check = runner ?? defaultProbeBinary;
  const hasBwrap = process.platform === 'linux' && check('bwrap', ['--version']);
  const bwrapUserNsOk = hasBwrap && (runner
    ? check('bwrap', ['--unshare-user', '--ro-bind', '/', '/', 'true'])
    : check('bwrap', ['--unshare-user', '--ro-bind', '/usr', '/usr', 'true']));
  const caps: SandboxCapabilities = {
    platform: process.platform,
    hasDocker: check('docker', ['info']),
    hasPodman: check('podman', ['info']),
    hasBwrap,
    bwrapUserNsOk,
    hasSandboxExec: process.platform === 'darwin' && (runner ? check('sandbox-exec', ['-h']) : existsSync('/usr/bin/sandbox-exec')),
    hasWslBwrap: process.platform === 'win32' && check('wsl', ['--', 'bwrap', '--version']),
  };
  if (!runner) {
    cachedCaps = caps;
    cachedCapsAt = Date.now();
  }
  return caps;
}
