/**
 * @fileoverview macOS Tier-1 Seatbelt (`sandbox-exec` / SBPL) sandbox backend
 * denying reads to host credential dirs and writes to `.git/hooks`, `.git/config`,
 * and harness config dirs (MX-133).
 */
import type { BackendPlanResult, EnforcementGap, SandboxPolicy } from '../sandbox-policy.types.ts';

function escapeSbplPath(targetPath: string): string {
  return targetPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/** Synthesizes a hardened macOS Seatbelt SBPL profile from a unified `SandboxPolicy`. */
export function buildDarwinSbplFromPolicy(params: {
  workspacePath: string;
  scratchPath: string;
  policy: SandboxPolicy;
}): string {
  const { policy } = params;
  const networkDirective = policy.networkMode === 'none'
    ? '(deny network-outbound)\n(deny network-inbound)'
    : '(allow network*)';

  const denyReadRules = policy.deniedReadPaths
    .map((p) => `(deny file-read* (subpath "${escapeSbplPath(p)}"))`);

  const denyWriteRules = policy.deniedWritePaths
    .map((p) => `(deny file-write* (subpath "${escapeSbplPath(p)}"))`);

  const writePaths = [
    params.workspacePath,
    params.scratchPath,
    '/tmp',
  ].map((p) => `(subpath "${escapeSbplPath(p)}")`).join(' ');

  return [
    '(version 1)',
    '(deny default)',
    '(allow process*)',
    '(allow sysctl-read)',
    '(allow file-read*)',
    ...denyReadRules,
    `(allow file-write* ${writePaths})`,
    ...denyWriteRules,
    networkDirective,
  ].join('\n');
}

/** Plans a macOS Tier-1 `sandbox-exec` execution and reports enforcement gaps. */
export function planDarwinSeatbeltExecution(opts: {
  command: string;
  cwd: string;
  scratchPath: string;
  policy: SandboxPolicy;
  hasSandboxExec: boolean;
}): BackendPlanResult {
  const gaps: EnforcementGap[] = [];

  if (!opts.hasSandboxExec) {
    gaps.push({
      capability: 'os-sandbox',
      reason: 'macOS sandbox-exec binary is unavailable.',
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
    capability: 'seatbelt-deprecation',
    reason: 'macOS sandbox-exec (Seatbelt) is deprecated by Apple; test across OS releases.',
    severity: 'advisory',
  });

  const sbplProfile = buildDarwinSbplFromPolicy({
    workspacePath: opts.cwd,
    scratchPath: opts.scratchPath,
    policy: opts.policy,
  });

  return {
    supported: true,
    file: 'sandbox-exec',
    args: ['-p', sbplProfile, 'sh', '-c', opts.command],
    shell: false,
    actualTier: 'TIER1_KERNEL',
    enforcementGaps: gaps,
  };
}
