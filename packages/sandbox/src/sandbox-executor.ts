/**
 * @fileoverview Verified sandbox execution planner combining command classification,
 * Clean-Room environment sanitization, kernel/container profile synthesis, and
 * pre-turn workspace checkpointing per ADR D11.
 */

import { createCleanProcessEnv } from '../../security-vault/src/index.ts';
import { classifyShellCommand } from './ast-classifier.ts';
import type { CommandClassification } from './ast-classifier.ts';
import { buildKernelSandboxProfile } from './kernel-profile.ts';
import type {
  SandboxBackendMode,
  SandboxPlatform,
  SandboxProfile,
} from './kernel-profile.ts';
import {
  createDefaultSandboxPolicy,
  selectSandboxTier,
  type SandboxPolicy,
  type SandboxRiskSignals,
} from './sandbox-policy.types.ts';
import { WorkspaceCheckpointer } from './workspace-checkpointer.ts';
import type { CheckpointSummary } from './workspace-checkpointer.ts';

/** Input parameters required to prepare a sandboxed shell execution turn. */
export interface SandboxExecutionParams {
  command: string;
  workspaceDir: string;
  scratchDir: string;
  bypassSandbox: boolean;
  bypassApproved: boolean;
  approvedPrefixes: readonly string[];
  turnId: string;
  sourceEnv: Record<string, string | undefined>;
  sessionNodeId: string;
  platform?: SandboxPlatform;
  mode?: SandboxBackendMode;
  memoryLimitMb?: number;
  pidsLimit?: number;
  policy?: SandboxPolicy;
  riskSignals?: SandboxRiskSignals;
}

/** Verified execution plan produced prior to spawning a child process. */
export interface SandboxExecutionPlan {
  command: string;
  classification: CommandClassification;
  profile: SandboxProfile;
  policy: SandboxPolicy;
  cleanEnv: Record<string, string>;
  checkpoint: CheckpointSummary;
  networkAllowed: boolean;
}

function resolveRuntimePlatform(explicit?: SandboxPlatform): SandboxPlatform {
  if (explicit) return explicit;
  if (process.platform === 'win32' || process.platform === 'darwin' || process.platform === 'linux') {
    return process.platform;
  }
  return 'linux';
}

/**
 * Coordinates pre-execution security gates before any agent shell command runs:
 * command classification, secret stripping, sandbox profile generation, and checkpointing.
 */
export class SandboxExecutor {
  private readonly checkpointer: WorkspaceCheckpointer;

  /** Creates a `SandboxExecutor` instance with an optional custom `WorkspaceCheckpointer`. */
  constructor(checkpointer?: WorkspaceCheckpointer) {
    this.checkpointer = checkpointer ?? new WorkspaceCheckpointer();
  }

  /**
   * Validates the command, strips sensitive environment variables, builds the sandbox
   * profile, and snapshots the workspace prior to execution.
   */
  prepareExecution(params: SandboxExecutionParams): SandboxExecutionPlan {
    const classification = classifyShellCommand(params.command, params.approvedPrefixes);

    if (classification.decision === 'BLOCK') {
      throw new Error(`Command blocked by sandbox classifier: ${classification.reason}`);
    }

    if (classification.decision === 'REQUIRE_ELEVATION' && !params.bypassApproved) {
      throw new Error(`Command requires explicit elevation approval: ${classification.reason}`);
    }

    const cleanEnv = createCleanProcessEnv(params.sourceEnv);
    cleanEnv['MATRIX_SESSION_NODE_ID'] = params.sessionNodeId;

    const networkAllowed = params.bypassSandbox && params.bypassApproved;
    const selectedTier = params.riskSignals ? selectSandboxTier(params.riskSignals) : (params.mode === 'container' ? 'TIER2_CONTAINER' : 'TIER1_KERNEL');
    const resolvedMode: SandboxBackendMode = params.mode ?? (selectedTier === 'TIER2_CONTAINER' ? 'container' : 'os-kernel');
    const policy = params.policy ?? createDefaultSandboxPolicy({
      workspacePath: params.workspaceDir,
      scratchPath: params.scratchDir,
      networkMode: networkAllowed ? 'full' : 'none',
      memoryLimitMb: params.memoryLimitMb,
      pidsLimit: params.pidsLimit,
      requestedTier: selectedTier,
      failClosed: !networkAllowed,
      allowDegradedHost: false,
    });
    const profile = buildKernelSandboxProfile({
      platform: resolveRuntimePlatform(params.platform),
      mode: resolvedMode,
      workspacePath: params.workspaceDir,
      scratchPath: params.scratchDir,
      allowNetwork: networkAllowed,
      memoryLimitMb: policy.memoryLimitMb,
      pidsLimit: policy.pidsLimit,
    });

    const checkpoint = this.checkpointer.createCheckpoint(params.workspaceDir, params.turnId);

    return {
      command: params.command,
      classification,
      profile,
      policy,
      cleanEnv,
      checkpoint,
      networkAllowed,
    };
  }
}
