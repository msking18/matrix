/**
 * @fileoverview Linux Tier-1 Bubblewrap (`bwrap`) sandbox backend with explicit
 * system read-only binds, credential masking, git metadata protection, and
 * unprivileged user-namespace gap reporting (MX-133).
 */
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import type { BackendPlanResult, EnforcementGap, SandboxPolicy } from '../sandbox-policy.types.ts';

const LINUX_SYSTEM_RO_DIRS = ['/usr', '/bin', '/lib', '/lib64', '/etc', '/opt'] as const;

export interface LinuxBwrapPlanOptions {
  command: string;
  cwd: string;
  scratchPath: string;
  policy: SandboxPolicy;
  hasBwrap: boolean;
  bwrapUserNsOk: boolean;
  /** Optional override for path-existence checks (used in unit tests). */
  pathExists?: (targetPath: string) => boolean;
}

/** Builds `bwrap` command-line arguments enforcing explicit FS & network scoping. */
export function buildLinuxBwrapArgs(params: {
  cwd: string;
  scratchPath: string;
  policy: SandboxPolicy;
  pathExists?: (targetPath: string) => boolean;
}): string[] {
  const exists = params.pathExists ?? existsSync;
  const args: string[] = [
    '--unshare-pid',
    '--unshare-ipc',
    ...(params.policy.networkMode === 'none' ? ['--unshare-net'] : []),
    '--die-with-parent',
    '--new-session',
  ];

  // Explicit read-only system binds instead of broad `--ro-bind / /`.
  for (const sysDir of LINUX_SYSTEM_RO_DIRS) {
    if (exists(sysDir)) {
      args.push('--ro-bind', sysDir, sysDir);
    }
  }
  args.push('--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp');

  // Mask denied read paths (e.g., ~/.ssh, ~/.aws, ~/.matrix) with empty tmpfs/ro overlays.
  for (const denied of params.policy.deniedReadPaths) {
    if (exists(denied)) {
      args.push('--tmpfs', denied);
    }
  }

  // Bind only allowed writable paths (workspace + scratch).
  args.push('--bind', params.cwd, params.cwd);
  if (params.scratchPath !== params.cwd) {
    args.push('--bind', params.scratchPath, params.scratchPath);
  }

  // Overlay read-only binds on denied write paths (.git/hooks, .git/config, .matrix).
  for (const deniedWrite of params.policy.deniedWritePaths) {
    const parentExists = exists(dirname(deniedWrite));
    if (parentExists && exists(deniedWrite)) {
      args.push('--ro-bind', deniedWrite, deniedWrite);
    }
  }

  args.push('--chdir', params.cwd);
  return args;
}

/** Plans a Linux Tier-1 `bwrap` execution and reports any unenforceable policy gaps. */
export function planLinuxBwrapExecution(opts: LinuxBwrapPlanOptions): BackendPlanResult {
  const gaps: EnforcementGap[] = [];

  if (!opts.hasBwrap) {
    gaps.push({
      capability: 'os-sandbox',
      reason: 'Bubblewrap (bwrap) binary is not installed on Linux host.',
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

  if (!opts.bwrapUserNsOk) {
    gaps.push({
      capability: 'user-namespaces',
      reason: 'Unprivileged user namespaces are restricted on this Linux host (e.g., AppArmor).',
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

  gaps.push({
    capability: 'resource-limits',
    reason: 'bwrap does not enforce cgroup memory limits natively; relies on timeout/kill.',
    severity: 'advisory',
  });

  const args = buildLinuxBwrapArgs({
    cwd: opts.cwd,
    scratchPath: opts.scratchPath,
    policy: opts.policy,
    pathExists: opts.pathExists,
  });

  return {
    supported: true,
    file: 'bwrap',
    args: [...args, '--', 'sh', '-c', opts.command],
    shell: false,
    actualTier: 'TIER1_KERNEL',
    enforcementGaps: gaps,
  };
}
