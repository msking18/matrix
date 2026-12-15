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

export { probeSandboxCapabilities, resolveSandboxSpawnSpec } from './sandbox-spawn.helper.ts';
export type { ActualSandboxTier, SandboxCapabilities, SandboxSpawnSpec } from './sandbox-spawn.helper.ts';

export {
  compileGitignoreRule,
  createGitignoreMatcher,
  IMMUTABLE_IGNORED_DIRS,
  matchesGitignoreRule,
} from './gitignore.ts';
export type { CompiledGitignoreRule, GitignoreMatcher } from './gitignore.ts';
