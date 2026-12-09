/**
 * @fileoverview Runtime sandbox capability probing and spawn-spec resolution
 * translating `buildKernelSandboxProfile` into concrete OS-kernel (`bwrap` /
 * `sandbox-exec`), container (`docker`), or honest `HOST_CLEAN_ENV_AST` specs.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { buildKernelSandboxProfile, type SandboxPlatform } from './kernel-profile.ts';

export type ActualSandboxTier = 'TIER1_KERNEL' | 'TIER2_CONTAINER' | 'HOST_CLEAN_ENV_AST';

export interface SandboxCapabilities {
  platform: NodeJS.Platform;
  hasDocker: boolean;
  hasBwrap: boolean;
  hasSandboxExec: boolean;
}

export interface SandboxSpawnSpec {
  file: string;
  args: string[];
  shell: boolean;
  actualTier: ActualSandboxTier;
  fallbackReason?: string;
}

let cachedCaps: SandboxCapabilities | null = null;

function defaultProbeBinary(bin: string, args: string[]): boolean {
  try {
    const res = spawnSync(bin, args, { timeout: 1500, stdio: 'ignore', windowsHide: true });
    return !res.error && res.status === 0;
  } catch {
    return false;
  }
}

/** Probes host availability of Docker, Linux `bwrap`, and macOS `sandbox-exec`. */
export function probeSandboxCapabilities(runner?: (bin: string, args: string[]) => boolean): SandboxCapabilities {
  if (!runner && cachedCaps) return cachedCaps;
  const check = runner ?? defaultProbeBinary;
  const caps: SandboxCapabilities = {
    platform: process.platform,
    hasDocker: check('docker', ['--version']),
    hasBwrap: process.platform === 'linux' && check('bwrap', ['--version']),
    hasSandboxExec: process.platform === 'darwin' && (runner ? check('sandbox-exec', ['-h']) : existsSync('/usr/bin/sandbox-exec')),
  };
  if (!runner) cachedCaps = caps;
  return caps;
}

function resolvePlatform(explicit?: SandboxPlatform): SandboxPlatform {
  if (explicit) return explicit;
  if (process.platform === 'win32' || process.platform === 'darwin' || process.platform === 'linux') {
    return process.platform;
  }
  return 'linux';
}

/** Resolves a concrete process spawn specification and honest sandbox tier. */
export function resolveSandboxSpawnSpec(params: {
  command: string;
  cwd: string;
  scratchDir?: string;
  requestedMode?: 'TIER1_KERNEL' | 'TIER2_CONTAINER';
  allowNetwork?: boolean;
  containerImage?: string;
  platform?: SandboxPlatform;
  capabilities?: SandboxCapabilities;
}): SandboxSpawnSpec {
  const platform = resolvePlatform(params.platform);
  const caps = params.capabilities ?? probeSandboxCapabilities();
  const requested = params.requestedMode ?? 'TIER1_KERNEL';
  const scratchPath = params.scratchDir ?? tmpdir();

  if (requested === 'TIER2_CONTAINER') {
    if (caps.hasDocker) {
      const profile = buildKernelSandboxProfile({
        platform,
        mode: 'container',
        workspacePath: params.cwd,
        scratchPath,
        allowNetwork: Boolean(params.allowNetwork),
      });
      return {
        file: 'docker',
        args: [...profile.args, params.containerImage ?? 'node:24-alpine', 'sh', '-c', params.command],
        shell: false,
        actualTier: 'TIER2_CONTAINER',
      };
    }
    return {
      file: params.command,
      args: [],
      shell: true,
      actualTier: 'HOST_CLEAN_ENV_AST',
      fallbackReason: 'Docker runtime not available; executed on host with clean-env + AST gate.',
    };
  }

  if (platform === 'linux' && caps.hasBwrap) {
    const profile = buildKernelSandboxProfile({
      platform: 'linux',
      mode: 'os-kernel',
      workspacePath: params.cwd,
      scratchPath,
      allowNetwork: Boolean(params.allowNetwork),
    });
    if (profile.backend === 'os-kernel' && profile.platform === 'linux') {
      return {
        file: profile.command,
        args: [...profile.args, '--', 'sh', '-c', params.command],
        shell: false,
        actualTier: 'TIER1_KERNEL',
      };
    }
  }

  if (platform === 'darwin' && caps.hasSandboxExec) {
    const profile = buildKernelSandboxProfile({
      platform: 'darwin',
      mode: 'os-kernel',
      workspacePath: params.cwd,
      scratchPath,
      allowNetwork: Boolean(params.allowNetwork),
    });
    if (profile.backend === 'os-kernel' && profile.platform === 'darwin') {
      return {
        file: profile.command,
        args: [...profile.args, 'sh', '-c', params.command],
        shell: false,
        actualTier: 'TIER1_KERNEL',
      };
    }
  }

  return {
    file: params.command,
    args: [],
    shell: true,
    actualTier: 'HOST_CLEAN_ENV_AST',
    fallbackReason: platform === 'win32'
      ? 'Windows host uses clean-env + AST gate (AppContainer launcher not present).'
      : `OS kernel sandbox binary unavailable on ${platform}; executed on host with clean-env + AST gate.`,
  };
}
