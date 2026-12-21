/**
 * @fileoverview Runtime sandbox capability probing and policy-driven spawn-spec
 * resolution across Linux `bwrap`, macOS `sandbox-exec`, Windows WSL2 `bwrap`,
 * Docker/Podman Tier 2 containers, `HOST_DEGRADED`, and `FAIL_CLOSED` (MX-133).
 */
import { tmpdir } from 'node:os';
import type { SandboxPlatform } from './kernel-profile.ts';
import {
  clearSandboxCapabilitiesCache,
  getCachedSandboxCapabilities,
  probeSandboxCapabilities,
  probeSandboxCapabilitiesAsync,
  type SandboxCapabilities,
} from './sandbox-capabilities.helper.ts';
import {
  createDefaultSandboxPolicy,
  hasBlockingGap,
  type ActualSandboxTier,
  type BackendPlanResult,
  type EnforcementGap,
  type SandboxPolicy,
} from './sandbox-policy.types.ts';
import { detectDevcontainerImage, planContainerExecution } from './backends/container.backend.ts';
import { buildSessionExecArgs, ensureSessionContainer } from './backends/session-container.manager.ts';
import { planDarwinSeatbeltExecution } from './backends/darwin-seatbelt.backend.ts';
import { planLinuxBwrapExecution } from './backends/linux-bwrap.backend.ts';
import { planWin32Execution } from './backends/win32-host.backend.ts';

export type { ActualSandboxTier, SandboxCapabilities };
export {
  clearSandboxCapabilitiesCache,
  getCachedSandboxCapabilities,
  probeSandboxCapabilities,
  probeSandboxCapabilitiesAsync,
};

export interface SandboxSpawnSpec {
  file: string;
  args: string[];
  shell: boolean;
  actualTier: ActualSandboxTier;
  enforcementGaps: EnforcementGap[];
  containerName?: string;
  blocked?: boolean;
  fallbackReason?: string;
}

function resolvePlatform(explicit?: SandboxPlatform): SandboxPlatform {
  if (explicit) return explicit;
  if (process.platform === 'win32' || process.platform === 'darwin' || process.platform === 'linux') {
    return process.platform;
  }
  return 'linux';
}

function toSpec(plan: BackendPlanResult): SandboxSpawnSpec {
  return {
    file: plan.file,
    args: plan.args,
    shell: plan.shell,
    actualTier: plan.actualTier,
    enforcementGaps: plan.enforcementGaps,
    ...(plan.fallbackReason ? { fallbackReason: plan.fallbackReason } : {}),
  };
}

/** Resolves a concrete process spawn specification, escalating to Tier 2 or failing closed on blocking gaps. */
export function resolveSandboxSpawnSpec(params: {
  command: string;
  cwd: string;
  scratchDir?: string;
  requestedMode?: 'TIER1_KERNEL' | 'TIER2_CONTAINER';
  allowNetwork?: boolean;
  containerImage?: string;
  platform?: SandboxPlatform;
  capabilities?: SandboxCapabilities;
  policy?: SandboxPolicy;
  failClosed?: boolean;
  allowDegradedHost?: boolean;
  sessionKey?: string;
  pathExists?: (targetPath: string) => boolean;
}): SandboxSpawnSpec {
  const platform = resolvePlatform(params.platform);
  const caps = params.capabilities ?? probeSandboxCapabilities();
  const scratchPath = params.scratchDir ?? tmpdir();

  const policy = params.policy ?? createDefaultSandboxPolicy({
    workspacePath: params.cwd,
    scratchPath,
    networkMode: params.allowNetwork ? 'full' : 'none',
    requestedTier: params.requestedMode ?? 'TIER1_KERNEL',
    failClosed: params.failClosed ?? false,
    allowDegradedHost: params.allowDegradedHost ?? (params.failClosed === true ? false : true),
  });

  const requested = params.policy ? policy.requestedTier : (params.requestedMode ?? 'TIER1_KERNEL');

  const effectiveImage = params.containerImage?.trim()
    || (params.sessionKey ? detectDevcontainerImage(params.cwd) : undefined);

  const tryContainer = (): BackendPlanResult => planContainerExecution({
    command: params.command,
    cwd: params.cwd,
    scratchPath,
    policy,
    hasDocker: caps.hasDocker,
    hasPodman: caps.hasPodman,
    containerImage: effectiveImage,
    pathExists: params.pathExists,
  });

  const wrapSessionContainer = (plan: BackendPlanResult): SandboxSpawnSpec => {
    if (!params.sessionKey || plan.actualTier !== 'TIER2_CONTAINER' || !plan.supported || hasBlockingGap(plan.enforcementGaps)) {
      return toSpec(plan);
    }
    const runtime = plan.file === 'podman' ? 'podman' : 'docker';
    const session = ensureSessionContainer({
      runtime,
      cwd: params.cwd,
      scratchPath,
      policy,
      containerImage: effectiveImage,
      pathExists: params.pathExists,
    });
    if (!session.ok) {
      return handleFallback(
        params.command,
        [...plan.enforcementGaps, { capability: 'container-session', reason: session.error, severity: 'blocking' }],
        policy,
        session.error,
      );
    }
    return {
      file: runtime,
      args: buildSessionExecArgs(session.containerName, params.command),
      shell: false,
      actualTier: 'TIER2_CONTAINER',
      containerName: session.containerName,
      enforcementGaps: plan.enforcementGaps,
      ...(plan.fallbackReason ? { fallbackReason: plan.fallbackReason } : {}),
    };
  };

  if (requested === 'TIER2_CONTAINER') {
    const containerPlan = tryContainer();
    if (containerPlan.supported && !hasBlockingGap(containerPlan.enforcementGaps)) {
      return wrapSessionContainer(containerPlan);
    }
    return handleFallback(params.command, containerPlan.enforcementGaps, policy, containerPlan.fallbackReason);
  }

  let tier1Plan: BackendPlanResult;
  if (platform === 'linux') {
    tier1Plan = planLinuxBwrapExecution({
      command: params.command,
      cwd: params.cwd,
      scratchPath,
      policy,
      hasBwrap: caps.hasBwrap,
      bwrapUserNsOk: caps.bwrapUserNsOk,
      pathExists: params.pathExists,
    });
  } else if (platform === 'darwin') {
    tier1Plan = planDarwinSeatbeltExecution({
      command: params.command,
      cwd: params.cwd,
      scratchPath,
      policy,
      hasSandboxExec: caps.hasSandboxExec,
    });
  } else {
    tier1Plan = planWin32Execution({
      command: params.command,
      cwd: params.cwd,
      scratchPath,
      policy,
      hasWslBwrap: caps.hasWslBwrap,
    });
  }

  if (tier1Plan.supported && !hasBlockingGap(tier1Plan.enforcementGaps)) {
    return toSpec(tier1Plan);
  }

  // Auto-escalate to Tier 2 container when Tier 1 has blocking gaps and Docker/Podman is available.
  if (caps.hasDocker || caps.hasPodman) {
    const escalated = tryContainer();
    if (escalated.supported && !hasBlockingGap(escalated.enforcementGaps)) {
      return wrapSessionContainer({
        ...escalated,
        enforcementGaps: [...tier1Plan.enforcementGaps.map((g) => ({ ...g, severity: 'advisory' as const })), ...escalated.enforcementGaps],
        fallbackReason: `Escalated to Tier 2 container (${escalated.file}): ${tier1Plan.fallbackReason ?? 'Tier 1 gap detected.'}`,
      });
    }
  }

  return handleFallback(params.command, tier1Plan.enforcementGaps, policy, tier1Plan.fallbackReason);
}

function handleFallback(
  command: string,
  gaps: EnforcementGap[],
  policy: SandboxPolicy,
  reason?: string,
): SandboxSpawnSpec {
  const fallbackReason = reason ?? (gaps[0]?.reason ?? 'Sandbox backend could not satisfy policy.');
  if (policy.failClosed && !policy.allowDegradedHost) {
    return {
      file: command,
      args: [],
      shell: false,
      actualTier: 'FAIL_CLOSED',
      blocked: true,
      enforcementGaps: gaps,
      fallbackReason: `Fail-closed: ${fallbackReason}`,
    };
  }
  return {
    file: command,
    args: [],
    shell: true,
    actualTier: 'HOST_DEGRADED',
    enforcementGaps: gaps,
    fallbackReason,
  };
}
