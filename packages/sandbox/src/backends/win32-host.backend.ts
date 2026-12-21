/**
 * @fileoverview Windows Tier-1 / Tier-1.5 backend: probes WSL2 (`wsl -- bwrap`)
 * for real Linux namespace isolation when Docker/Podman are absent, and reports
 * honest blocking enforcement gaps on native Windows hosts (MX-133).
 */
import type { BackendPlanResult, EnforcementGap, SandboxPolicy } from '../sandbox-policy.types.ts';
import { buildLinuxBwrapArgs } from './linux-bwrap.backend.ts';

/** Converts a Windows drive path (`D:\foo\bar`) to a WSL2 mount path (`/mnt/d/foo/bar`). */
export function toWslPath(winPath: string): string {
  const m = winPath.match(/^([A-Za-z]):[\\/](.*)$/);
  if (m) {
    const drive = m[1]!.toLowerCase();
    const rest = m[2]!.replace(/\\/g, '/');
    return `/mnt/${drive}/${rest}`;
  }
  return winPath.replace(/\\/g, '/');
}

/**
 * Plans Windows execution: uses WSL2 + `bwrap` (Tier 1.5) when available,
 * otherwise returns explicit blocking enforcement gaps for native Windows.
 */
export function planWin32Execution(opts: {
  command: string;
  cwd: string;
  scratchPath: string;
  policy: SandboxPolicy;
  hasWslBwrap: boolean;
}): BackendPlanResult {
  if (opts.hasWslBwrap) {
    const wslCwd = toWslPath(opts.cwd);
    const wslScratch = toWslPath(opts.scratchPath);
    const wslPolicy: SandboxPolicy = {
      ...opts.policy,
      allowedReadPaths: opts.policy.allowedReadPaths.map(toWslPath),
      deniedReadPaths: opts.policy.deniedReadPaths.map(toWslPath),
      allowedWritePaths: opts.policy.allowedWritePaths.map(toWslPath),
      deniedWritePaths: opts.policy.deniedWritePaths.map(toWslPath),
    };
    const gaps: EnforcementGap[] = [];
    if (opts.policy.networkMode === 'allowlist' && !opts.policy.proxyUrl) {
      gaps.push({
        capability: 'network-allowlist',
        reason: 'Domain allowlist requested without an active host egress proxy URL.',
        severity: 'blocking',
      });
    }
    const bwrapArgs = buildLinuxBwrapArgs({
      cwd: wslCwd,
      scratchPath: wslScratch,
      policy: wslPolicy,
      pathExists: () => true,
    });
    return {
      supported: true,
      file: 'wsl',
      args: ['--', 'bwrap', ...bwrapArgs, '--', 'sh', '-c', opts.command],
      shell: false,
      actualTier: 'TIER1_WSL2_BWRAP',
      enforcementGaps: gaps,
    };
  }

  const gaps: EnforcementGap[] = [
    {
      capability: 'filesystem-isolation',
      reason: 'Native Windows has no Landlock/Seatbelt equivalent; AppContainer launcher not present.',
      severity: 'blocking',
    },
    {
      capability: 'network-isolation',
      reason: 'Outbound network blocking requires Tier 2 container, WSL2 bwrap, or WFP rules.',
      severity: 'blocking',
    },
    {
      capability: 'process-isolation',
      reason: 'Job Object memory/PID limits require native launcher or Tier 2 container.',
      severity: 'blocking',
    },
  ];

  return {
    supported: false,
    file: opts.command,
    args: [],
    shell: true,
    actualTier: 'FAIL_CLOSED',
    enforcementGaps: gaps,
    fallbackReason: 'Windows host lacks WSL2 bwrap and Tier 2 container runtime (Docker/Podman).',
  };
}
