/**
 * @fileoverview OS-Kernel (Tier 1) and Container (Tier 2) sandbox profile builder
 * implementing ADR D11's cross-platform isolation primitives for Windows, macOS, and Linux.
 */

/** Sandbox isolation tier backend selector. */
export type SandboxBackendMode = 'os-kernel' | 'container';

/** Target operating system platform for kernel sandbox profile generation. */
export type SandboxPlatform = 'win32' | 'darwin' | 'linux';

/** Configuration options for building a Tier-1 OS-Kernel or Tier-2 Container profile. */
export interface SandboxProfileOptions {
  platform: SandboxPlatform;
  mode: SandboxBackendMode;
  workspacePath: string;
  scratchPath: string;
  allowNetwork: boolean;
  memoryLimitMb?: number;
  pidsLimit?: number;
}

/** Windows Tier-1 AppContainer + Restricted Token + Job Object + WFP profile. */
export interface Win32KernelProfile {
  backend: 'os-kernel';
  platform: 'win32';
  mechanism: 'appcontainer-job-wfp';
  appContainer: { enabled: true; restrictedToken: true; integrityLevel: 'Low' };
  jobObject: { memoryLimitMb: number; pidsLimit: number; killOnJobClose: true };
  ntAclWritablePaths: readonly [string, string];
  wfp: { blockOutboundNetwork: boolean };
  allowNetwork: boolean;
}

/** macOS Tier-1 Seatbelt (`sandbox-exec`) SBPL profile. */
export interface DarwinKernelProfile {
  backend: 'os-kernel';
  platform: 'darwin';
  mechanism: 'sandbox-exec';
  command: 'sandbox-exec';
  sbplProfile: string;
  args: readonly string[];
  writablePaths: readonly [string, string];
  allowNetwork: boolean;
}

/** Linux Tier-1 Bubblewrap (`bwrap`) namespace/bind-mount profile. */
export interface LinuxKernelProfile {
  backend: 'os-kernel';
  platform: 'linux';
  mechanism: 'bwrap';
  command: 'bwrap';
  args: readonly string[];
  writablePaths: readonly [string, string];
  allowNetwork: boolean;
}

/** Tier-2 rootless Docker/Podman container execution profile. */
export interface ContainerSandboxProfile {
  backend: 'container';
  platform: SandboxPlatform;
  runtime: 'docker';
  args: readonly string[];
  writableMounts: readonly string[];
  allowNetwork: boolean;
}

/** Union of all supported Matrix sandbox execution profiles. */
export type SandboxProfile =
  | Win32KernelProfile
  | DarwinKernelProfile
  | LinuxKernelProfile
  | ContainerSandboxProfile;

const DEFAULT_MEMORY_LIMIT_MB = 2048;
const DEFAULT_PIDS_LIMIT = 256;

import { getDefaultDeniedReadPaths, getDefaultDeniedWritePaths } from './sandbox-policy.types.ts';

function escapeSbplPath(targetPath: string): string {
  return targetPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function buildDarwinSbplProfile(options: SandboxProfileOptions): string {
  const networkDirective = options.allowNetwork
    ? '(allow network*)'
    : '(deny network-outbound)\n(deny network-inbound)';
  const workspace = escapeSbplPath(options.workspacePath);
  const scratch = escapeSbplPath(options.scratchPath);
  const denyReads = getDefaultDeniedReadPaths()
    .map((p) => `(deny file-read* (subpath "${escapeSbplPath(p)}"))`);
  const denyWrites = getDefaultDeniedWritePaths(options.workspacePath)
    .map((p) => `(deny file-write* (subpath "${escapeSbplPath(p)}"))`);
  return [
    '(version 1)',
    '(deny default)',
    '(allow process*)',
    '(allow sysctl-read)',
    '(allow file-read*)',
    ...denyReads,
    `(allow file-write* (subpath "${workspace}") (subpath "${scratch}") (subpath "/tmp"))`,
    ...denyWrites,
    networkDirective,
  ].join('\n');
}

/**
 * Builds a structured Tier-1 OS-Kernel or Tier-2 Container sandbox profile enforcing
 * filesystem write scoping, process/memory quotas, and default-deny outbound networking.
 */
export function buildKernelSandboxProfile(options: SandboxProfileOptions): SandboxProfile {
  const memoryLimitMb = options.memoryLimitMb ?? DEFAULT_MEMORY_LIMIT_MB;
  const pidsLimit = options.pidsLimit ?? DEFAULT_PIDS_LIMIT;

  if (options.mode === 'container') {
    const args: string[] = [
      'run', '--rm', '--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid',
      ...(options.allowNetwork ? [] : ['--network=none']),
      `--memory=${memoryLimitMb}m`, `--pids-limit=${pidsLimit}`,
      '--security-opt=no-new-privileges', '--cap-drop=ALL',
      '-v', `${options.workspacePath}:/workspace:rw`,
      '-v', `${options.scratchPath}:/scratch:rw`,
      '-w', '/workspace',
    ];
    return {
      backend: 'container',
      platform: options.platform,
      runtime: 'docker',
      args,
      writableMounts: [options.workspacePath, options.scratchPath],
      allowNetwork: options.allowNetwork,
    };
  }

  if (options.platform === 'win32') {
    return {
      backend: 'os-kernel',
      platform: 'win32',
      mechanism: 'appcontainer-job-wfp',
      appContainer: { enabled: true, restrictedToken: true, integrityLevel: 'Low' },
      jobObject: { memoryLimitMb, pidsLimit, killOnJobClose: true },
      ntAclWritablePaths: [options.workspacePath, options.scratchPath],
      wfp: { blockOutboundNetwork: !options.allowNetwork },
      allowNetwork: options.allowNetwork,
    };
  }

  if (options.platform === 'darwin') {
    const sbplProfile = buildDarwinSbplProfile(options);
    return {
      backend: 'os-kernel',
      platform: 'darwin',
      mechanism: 'sandbox-exec',
      command: 'sandbox-exec',
      sbplProfile,
      args: ['-p', sbplProfile],
      writablePaths: [options.workspacePath, options.scratchPath],
      allowNetwork: options.allowNetwork,
    };
  }

  const args: string[] = [
    '--unshare-pid', '--unshare-ipc',
    ...(options.allowNetwork ? [] : ['--unshare-net']),
    '--die-with-parent', '--new-session',
    '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
    '--bind', options.workspacePath, options.workspacePath,
    '--bind', options.scratchPath, options.scratchPath,
    '--chdir', options.workspacePath,
  ];
  return {
    backend: 'os-kernel',
    platform: 'linux',
    mechanism: 'bwrap',
    command: 'bwrap',
    args,
    writablePaths: [options.workspacePath, options.scratchPath],
    allowNetwork: options.allowNetwork,
  };
}
