/**
 * @fileoverview Hardened Tier-2 container backend supporting both Docker and
 * rootless Podman with dropped capabilities, read-only rootfs, no runtime
 * socket mounts, and read-only overlays for `.git/hooks` and `.git/config` (MX-133).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { BackendPlanResult, EnforcementGap, SandboxPolicy } from '../sandbox-policy.types.ts';

export type ContainerRuntime = 'docker' | 'podman';

export const DEFAULT_CONTAINER_IMAGE = 'node:24-bookworm';
const SAFE_IMAGE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,200}$/;

/** Validates a Docker/OCI image reference, rejecting whitespace, metacharacters, or leading `-`. */
export function isSafeContainerImageName(image: string): boolean {
  const trimmed = String(image ?? '').trim();
  return Boolean(trimmed) && SAFE_IMAGE_RE.test(trimmed);
}

/** Reads `image` from `<workspacePath>/.devcontainer/devcontainer.json` when present and valid. */
export function detectDevcontainerImage(workspacePath: string): string | undefined {
  if (!workspacePath) return undefined;
  const cfgPath = join(workspacePath, '.devcontainer', 'devcontainer.json');
  if (!existsSync(cfgPath)) return undefined;
  try {
    const raw = readFileSync(cfgPath, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
    const parsed = JSON.parse(raw) as { image?: unknown };
    if (typeof parsed?.image === 'string' && isSafeContainerImageName(parsed.image)) {
      return parsed.image.trim();
    }
  } catch { /* ignore malformed devcontainer.json */ }
  return undefined;
}

/** Selects preferred container runtime: Docker first, then rootless Podman. */
export function selectContainerRuntime(caps: {
  hasDocker: boolean;
  hasPodman: boolean;
}): ContainerRuntime | null {
  if (caps.hasDocker) return 'docker';
  if (caps.hasPodman) return 'podman';
  return null;
}

/** Synthesizes hardened `docker`/`podman` run arguments from a `SandboxPolicy`. */
export function buildHardenedContainerArgs(params: {
  cwd: string;
  scratchPath: string;
  policy: SandboxPolicy;
  containerImage?: string;
  pathExists?: (targetPath: string) => boolean;
}): string[] {
  const exists = params.pathExists ?? existsSync;
  const { policy } = params;
  const args: string[] = [
    'run',
    '--rm',
    '--label', 'matrix.managed=true',
    '--read-only',
    '--tmpfs', '/tmp:rw,noexec,nosuid',
    ...(policy.networkMode === 'none' ? ['--network=none'] : []),
    `--memory=${policy.memoryLimitMb}m`,
    `--pids-limit=${policy.pidsLimit}`,
    '--security-opt=no-new-privileges',
    '--cap-drop=ALL',
    ...(process.platform === 'linux' && typeof process.getuid === 'function' && typeof process.getgid === 'function'
      ? ['--user', `${process.getuid()}:${process.getgid()}`]
      : []),
    '-v', `${params.cwd}:/workspace:rw`,
    '-v', `${params.scratchPath}:/scratch:rw`,
  ];

  // Overlay read-only binds for workspace-local denied write paths (.git/hooks, .git/config, .matrix).
  for (const deniedWrite of policy.deniedWritePaths) {
    const rel = relative(params.cwd, deniedWrite).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..') && !rel.includes(':') && exists(deniedWrite)) {
      args.push('-v', `${deniedWrite}:/workspace/${rel}:ro`);
    }
  }

  args.push('-w', '/workspace');
  const image = params.containerImage && isSafeContainerImageName(params.containerImage)
    ? params.containerImage.trim()
    : DEFAULT_CONTAINER_IMAGE;
  args.push(image);
  return args;
}

/** Plans a Tier-2 Docker/Podman container execution and reports any gaps. */
export function planContainerExecution(opts: {
  command: string;
  cwd: string;
  scratchPath: string;
  policy: SandboxPolicy;
  hasDocker: boolean;
  hasPodman: boolean;
  containerImage?: string;
  pathExists?: (targetPath: string) => boolean;
}): BackendPlanResult {
  const runtime = selectContainerRuntime(opts);
  const gaps: EnforcementGap[] = [];

  if (!runtime) {
    gaps.push({
      capability: 'container-runtime',
      reason: 'Neither Docker nor Podman runtime is available on host.',
      severity: 'blocking',
    });
    return {
      supported: false,
      file: opts.command,
      args: [],
      shell: true,
      actualTier: 'FAIL_CLOSED',
      enforcementGaps: gaps,
      fallbackReason: gaps[0].reason,
    };
  }

  if (opts.policy.networkMode === 'allowlist' && !opts.policy.proxyUrl) {
    gaps.push({
      capability: 'network-allowlist',
      reason: 'Domain allowlist requested without an active host egress proxy URL.',
      severity: 'blocking',
    });
  }

  const args = buildHardenedContainerArgs({
    cwd: opts.cwd,
    scratchPath: opts.scratchPath,
    policy: opts.policy,
    containerImage: opts.containerImage,
    pathExists: opts.pathExists,
  });

  return {
    supported: true,
    file: runtime,
    args: [...args, 'sh', '-c', opts.command],
    shell: false,
    actualTier: 'TIER2_CONTAINER',
    enforcementGaps: gaps,
  };
}
