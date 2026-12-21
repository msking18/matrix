/**
 * @fileoverview Unified cross-platform sandbox policy schema, enforcement-gap
 * reporting types, defaults, and strict monotonicity narrowing helpers (MX-133).
 */
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Network access mode enforced by a sandbox backend or egress proxy. */
export type SandboxNetworkMode = 'none' | 'allowlist' | 'full';

/** Concrete sandbox isolation tier reported honestly at runtime. */
export type ActualSandboxTier =
  | 'TIER1_KERNEL'
  | 'TIER1_WSL2_BWRAP'
  | 'TIER2_CONTAINER'
  | 'HOST_DEGRADED'
  | 'HOST_CLEAN_ENV_AST'
  | 'FAIL_CLOSED';

/** Describes a single policy requirement that a backend could not enforce. */
export interface EnforcementGap {
  capability: string;
  reason: string;
  severity: 'blocking' | 'advisory';
}

/** Single unified policy object consumed by every OS and container backend. */
export interface SandboxPolicy {
  allowedReadPaths: readonly string[];
  deniedReadPaths: readonly string[];
  allowedWritePaths: readonly string[];
  deniedWritePaths: readonly string[];
  networkMode: SandboxNetworkMode;
  allowedDomains?: readonly string[];
  blockedDomains?: readonly string[];
  proxyUrl?: string;
  memoryLimitMb: number;
  pidsLimit: number;
  timeoutMs?: number;
  requestedTier: 'TIER1_KERNEL' | 'TIER2_CONTAINER';
  failClosed: boolean;
  allowDegradedHost?: boolean;
}

/** Risk signals used by the harness (never the model) to select sandbox tier. */
export interface SandboxRiskSignals {
  isPackageInstall?: boolean;
  needsNetwork?: boolean;
  isUntrustedWorkspace?: boolean;
  isThirdPartyMcp?: boolean;
  isThirdPartyPlugin?: boolean;
  modelRequestedEscalation?: boolean;
  readOnly?: boolean;
}

/** Structured result returned by a per-OS backend planner. */
export interface BackendPlanResult {
  supported: boolean;
  file: string;
  args: string[];
  shell: boolean;
  actualTier: ActualSandboxTier;
  enforcementGaps: EnforcementGap[];
  fallbackReason?: string;
}

const DEFAULT_MEMORY_LIMIT_MB = 2048;
const DEFAULT_PIDS_LIMIT = 256;

const NETWORK_RANK: Record<SandboxNetworkMode, number> = {
  none: 0,
  allowlist: 1,
  full: 2,
};

/** Returns default host credential and harness-config paths denied to sandbox reads. */
export function getDefaultDeniedReadPaths(homeDir = homedir()): string[] {
  return [
    join(homeDir, '.ssh'),
    join(homeDir, '.aws'),
    join(homeDir, '.gnupg'),
    join(homeDir, '.kube'),
    join(homeDir, '.config', 'gh'),
    join(homeDir, '.npmrc'),
    join(homeDir, '.pypirc'),
    join(homeDir, '.matrix'),
  ];
}

/** Returns default git metadata and harness-config paths denied to sandbox writes. */
export function getDefaultDeniedWritePaths(workspacePath: string, homeDir = homedir()): string[] {
  return [
    join(workspacePath, '.git', 'hooks'),
    join(workspacePath, '.git', 'config'),
    join(workspacePath, '.matrix'),
    join(homeDir, '.matrix'),
  ];
}

/** Builds a default hardened `SandboxPolicy` for a workspace execution turn. */
export function createDefaultSandboxPolicy(opts: {
  workspacePath: string;
  scratchPath: string;
  homeDir?: string;
  networkMode?: SandboxNetworkMode;
  allowedDomains?: readonly string[];
  blockedDomains?: readonly string[];
  proxyUrl?: string;
  memoryLimitMb?: number;
  pidsLimit?: number;
  timeoutMs?: number;
  requestedTier?: 'TIER1_KERNEL' | 'TIER2_CONTAINER';
  failClosed?: boolean;
  allowDegradedHost?: boolean;
}): SandboxPolicy {
  const home = opts.homeDir ?? homedir();
  return {
    allowedReadPaths: [opts.workspacePath, opts.scratchPath],
    deniedReadPaths: getDefaultDeniedReadPaths(home),
    allowedWritePaths: [opts.workspacePath, opts.scratchPath],
    deniedWritePaths: getDefaultDeniedWritePaths(opts.workspacePath, home),
    networkMode: opts.networkMode ?? 'none',
    ...(opts.allowedDomains ? { allowedDomains: [...opts.allowedDomains] } : {}),
    ...(opts.blockedDomains ? { blockedDomains: [...opts.blockedDomains] } : {}),
    ...(opts.proxyUrl ? { proxyUrl: opts.proxyUrl } : {}),
    memoryLimitMb: opts.memoryLimitMb ?? DEFAULT_MEMORY_LIMIT_MB,
    pidsLimit: opts.pidsLimit ?? DEFAULT_PIDS_LIMIT,
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    requestedTier: opts.requestedTier ?? 'TIER1_KERNEL',
    failClosed: opts.failClosed ?? true,
    ...(opts.allowDegradedHost !== undefined ? { allowDegradedHost: opts.allowDegradedHost } : {}),
  };
}

function dedupeStrings(values: readonly string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function intersectDomainLists(
  parent?: readonly string[],
  child?: readonly string[],
): string[] | undefined {
  if (!parent?.length && !child?.length) return undefined;
  if (!parent?.length) return child ? dedupeStrings(child) : undefined;
  if (!child?.length) return dedupeStrings(parent);
  const parentSet = new Set(parent.map((d) => d.toLowerCase()));
  return dedupeStrings(child.filter((d) => parentSet.has(d.toLowerCase())));
}

/**
 * Produces a child `SandboxPolicy` that is guaranteed to be equal to or stricter
 * than `parent`. Sub-agents, swarms, and automations can never widen privileges.
 */
export function narrowSandboxPolicy(
  parent: SandboxPolicy,
  childOverrides?: Partial<SandboxPolicy>,
): SandboxPolicy {
  if (!childOverrides) {
    return {
      ...parent,
      allowedReadPaths: [...parent.allowedReadPaths],
      deniedReadPaths: [...parent.deniedReadPaths],
      allowedWritePaths: [...parent.allowedWritePaths],
      deniedWritePaths: [...parent.deniedWritePaths],
      ...(parent.allowedDomains ? { allowedDomains: [...parent.allowedDomains] } : {}),
      ...(parent.blockedDomains ? { blockedDomains: [...parent.blockedDomains] } : {}),
    };
  }

  const requestedNet = childOverrides.networkMode ?? parent.networkMode;
  const networkMode = NETWORK_RANK[requestedNet] <= NETWORK_RANK[parent.networkMode]
    ? requestedNet
    : parent.networkMode;

  const requestedTier =
    parent.requestedTier === 'TIER2_CONTAINER' || childOverrides.requestedTier === 'TIER2_CONTAINER'
      ? 'TIER2_CONTAINER'
      : 'TIER1_KERNEL';

  const allowedReadPaths = childOverrides.allowedReadPaths?.length
    ? dedupeStrings(childOverrides.allowedReadPaths.filter((p) =>
      parent.allowedReadPaths.some((pp) => p === pp || p.startsWith(`${pp}/`) || p.startsWith(`${pp}\\`))))
    : [...parent.allowedReadPaths];

  const allowedWritePaths = childOverrides.allowedWritePaths?.length
    ? dedupeStrings(childOverrides.allowedWritePaths.filter((p) =>
      parent.allowedWritePaths.some((pp) => p === pp || p.startsWith(`${pp}/`) || p.startsWith(`${pp}\\`))))
    : [...parent.allowedWritePaths];

  const memoryLimitMb = Math.min(parent.memoryLimitMb, childOverrides.memoryLimitMb ?? parent.memoryLimitMb);
  const pidsLimit = Math.min(parent.pidsLimit, childOverrides.pidsLimit ?? parent.pidsLimit);
  const timeoutMs = parent.timeoutMs !== undefined && childOverrides.timeoutMs !== undefined
    ? Math.min(parent.timeoutMs, childOverrides.timeoutMs)
    : (childOverrides.timeoutMs ?? parent.timeoutMs);

  const allowedDomains = intersectDomainLists(parent.allowedDomains, childOverrides.allowedDomains);
  const blockedDomains = dedupeStrings([
    ...(parent.blockedDomains ?? []),
    ...(childOverrides.blockedDomains ?? []),
  ]);

  return {
    allowedReadPaths,
    deniedReadPaths: dedupeStrings([...parent.deniedReadPaths, ...(childOverrides.deniedReadPaths ?? [])]),
    allowedWritePaths,
    deniedWritePaths: dedupeStrings([...parent.deniedWritePaths, ...(childOverrides.deniedWritePaths ?? [])]),
    networkMode,
    ...(allowedDomains ? { allowedDomains } : {}),
    ...(blockedDomains.length ? { blockedDomains } : {}),
    ...(parent.proxyUrl || childOverrides.proxyUrl ? { proxyUrl: childOverrides.proxyUrl ?? parent.proxyUrl } : {}),
    memoryLimitMb: Math.max(64, memoryLimitMb),
    pidsLimit: Math.max(1, pidsLimit),
    ...(timeoutMs !== undefined ? { timeoutMs: Math.max(100, timeoutMs) } : {}),
    requestedTier,
    failClosed: parent.failClosed || Boolean(childOverrides.failClosed),
    allowDegradedHost: Boolean(parent.allowDegradedHost) && (childOverrides.allowDegradedHost ?? true),
  };
}

/**
 * Harness-owned tier selector driven strictly by risk signals.
 * The model may request escalation (`modelRequestedEscalation`), never downgrade.
 */
export function selectSandboxTier(signals: SandboxRiskSignals): 'TIER1_KERNEL' | 'TIER2_CONTAINER' {
  if (
    signals.isPackageInstall ||
    signals.needsNetwork ||
    signals.isUntrustedWorkspace ||
    signals.isThirdPartyMcp ||
    signals.isThirdPartyPlugin ||
    signals.modelRequestedEscalation
  ) {
    return 'TIER2_CONTAINER';
  }
  return 'TIER1_KERNEL';
}

/** Returns true when a list of enforcement gaps contains any blocking gap. */
export function hasBlockingGap(gaps: readonly EnforcementGap[]): boolean {
  return gaps.some((g) => g.severity === 'blocking');
}
