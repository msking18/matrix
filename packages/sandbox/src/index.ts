/**
 * @fileoverview Public barrel exports for `@matrix/sandbox`, implementing
 * Matrix ADR D11's 4-Tier OS-Kernel & Container Agent Execution Sandbox.
 */

export { classifyShellCommand } from './ast-classifier.ts';
export type { CommandClassification, CommandDecision } from './ast-classifier.ts';

export { buildKernelSandboxProfile } from './kernel-profile.ts';
export type {
  ContainerSandboxProfile,
  DarwinKernelProfile,
  LinuxKernelProfile,
  SandboxBackendMode,
  SandboxPlatform,
  SandboxProfile,
  SandboxProfileOptions,
  Win32KernelProfile,
} from './kernel-profile.ts';

export {
  assertWritableWorkspacePath,
  WorkspaceCheckpointer,
} from './workspace-checkpointer.ts';
export type { CheckpointSummary, RollbackSummary } from './workspace-checkpointer.ts';

export {
  collectReferencedBlobHashes,
  deleteCheckpointDir,
  getCasBlobPath,
  isSafeCheckpointId,
  isValidSha256,
  OBJECTS_DIR_NAME,
  pruneWorkspaceCheckpoints,
  readCasBlob,
  sweepUnreferencedObjects,
  writeCasBlob,
} from './checkpoint-cas.helper.ts';
export type { WorkspaceCheckpointPruneResult } from './checkpoint-cas.helper.ts';

export { SandboxExecutor } from './sandbox-executor.ts';
export type { SandboxExecutionParams, SandboxExecutionPlan } from './sandbox-executor.ts';

export {
  clearSandboxCapabilitiesCache,
  getCachedSandboxCapabilities,
  probeSandboxCapabilities,
  probeSandboxCapabilitiesAsync,
  resolveSandboxSpawnSpec,
} from './sandbox-spawn.helper.ts';
export type { ActualSandboxTier, SandboxCapabilities, SandboxSpawnSpec } from './sandbox-spawn.helper.ts';

export {
  createDefaultSandboxPolicy,
  getDefaultDeniedReadPaths,
  getDefaultDeniedWritePaths,
  hasBlockingGap,
  narrowSandboxPolicy,
  selectSandboxTier,
} from './sandbox-policy.types.ts';
export type {
  BackendPlanResult,
  EnforcementGap,
  SandboxNetworkMode,
  SandboxPolicy,
  SandboxRiskSignals,
} from './sandbox-policy.types.ts';

export { buildLinuxBwrapArgs, planLinuxBwrapExecution } from './backends/linux-bwrap.backend.ts';
export { buildDarwinSbplFromPolicy, planDarwinSeatbeltExecution } from './backends/darwin-seatbelt.backend.ts';
export { planWin32Execution, toWslPath } from './backends/win32-host.backend.ts';
export {
  buildHardenedContainerArgs,
  DEFAULT_CONTAINER_IMAGE,
  detectDevcontainerImage,
  isSafeContainerImageName,
  planContainerExecution,
  selectContainerRuntime,
} from './backends/container.backend.ts';
export type { ContainerRuntime } from './backends/container.backend.ts';
export {
  buildSessionExecArgs,
  ensureSessionContainer,
  listActiveSessionContainers,
  stopAllSessionContainers,
  stopSessionContainer,
} from './backends/session-container.manager.ts';
export type { SessionContainerEntry } from './backends/session-container.manager.ts';

export {
  compileGitignoreRule,
  createGitignoreMatcher,
  IMMUTABLE_IGNORED_DIRS,
  matchesGitignoreRule,
} from './gitignore.ts';
export type { CompiledGitignoreRule, GitignoreMatcher } from './gitignore.ts';
