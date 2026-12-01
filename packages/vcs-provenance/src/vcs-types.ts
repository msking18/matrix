/**
 * @fileoverview Shared VCS isolation, AST symbol anchoring, and Swarm 3-Way
 * Trial-Merge contracts for `@matrix/vcs-provenance` (ADR D3 & ADR D12).
 */

import type {
  ProvenanceCommitManifest,
  VCSKind,
} from '../../shared-types/src/index.ts';

/** Result returned by an external VCS CLI command invocation. */
export interface VcsCommandResult {
  /** Process exit code (`0` indicates success). */
  exitCode: number;
  /** Standard output string. */
  stdout: string;
  /** Standard error string. */
  stderr: string;
}

/** Injectable command runner allowing deterministic unit tests without spawning real binaries. */
export type VcsCommandRunner = (
  command: string,
  args: string[],
  cwd: string,
) => Promise<VcsCommandResult>;

/** Handle describing an isolated workspace provisioned for a parallel agent branch. */
export interface IsolatedWorkspaceHandle {
  /** VCS backend managing this isolated workspace. */
  kind: VCSKind;
  /** Root repository path from which the workspace was branched. */
  rootWorkspacePath: string;
  /** Isolated directory path where the agent edits files exclusively. */
  isolatedPath: string;
  /** Branch name, Jujutsu workspace ID, or snapshot identifier. */
  branchOrTaskId: string;
  /** Base revision SHA or change ID before edits began. */
  baseRevisionId?: string;
}

/** Outcome of merging or applying an isolated workspace back into the parent workspace. */
export interface MergeResult {
  /** True when changes applied cleanly without unresolved conflicts. */
  merged: boolean;
  /** Relative paths with merge conflicts when `merged === false`. */
  conflictFiles: string[];
  /** Resulting commit SHA or change ID if a commit was created. */
  revisionId?: string;
  /** Human-readable status summary. */
  summary: string;
}

/**
 * Pluggable Version Control System interface supporting Git, Jujutsu, Mercurial,
 * Subversion, and directory-snapshot fallback repositories.
 */
export interface VCSAdapter {
  /** Canonical VCS kind implemented by this adapter. */
  readonly kind: VCSKind;
  /** Returns true when `workspacePath` is managed by this VCS system. */
  detect(workspacePath: string): Promise<boolean>;
  /** Provisions an isolated worktree or snapshot workspace for parallel execution. */
  createIsolatedWorkspace(
    workspacePath: string,
    branchOrTaskName: string,
  ): Promise<IsolatedWorkspaceHandle>;
  /** Merges or applies changes from an isolated workspace back to the root workspace. */
  mergeOrApplyWorkspace(handle: IsolatedWorkspaceHandle): Promise<MergeResult>;
  /** Persists structured line/AST code provenance metadata for a committed revision. */
  persistCommitProvenance(
    workspacePath: string,
    revisionId: string,
    manifest: ProvenanceCommitManifest,
  ): Promise<void>;
  /** Reads persisted code provenance metadata for a given revision, if present. */
  readCommitProvenance(
    workspacePath: string,
    revisionId: string,
  ): Promise<ProvenanceCommitManifest | null>;
}

/** Enclosing AST symbol range extracted from source code for shift-resilient tracking. */
export interface AstSymbolRange {
  /** Qualified symbol name (e.g., `AuthService.validateToken`). */
  symbolPath: string;
  /** 1-based inclusive start line. */
  startLine: number;
  /** 1-based inclusive end line. */
  endLine: number;
}

/** Cryptographic lock over shared contract files prior to parallel swarm branching. */
export interface SwarmContractLock {
  /** Workspace or conversation scope identifier. */
  scopeId: string;
  /** Map of workspace-relative contract file paths to SHA-256 digests. */
  fileHashes: Record<string, string>;
  /** ISO-8601 lock timestamp. */
  lockedAt: string;
}

/** Single parallel agent branch submitted to the 3-Way Trial-Merge Reconciler. */
export interface TrialMergeBranchInput {
  /** Originating conversation DAG node ID. */
  nodeId: string;
  /** Model ID active on this branch. */
  modelId: string;
  /** Map of modified/full workspace-relative file contents on this branch. */
  files: Record<string, string>;
}

/** Result produced by `SwarmMergeReconciler.performTrialMerge`. */
export interface TrialMergeReport {
  /** True when all parallel branches merged cleanly and passed verification checks. */
  clean: boolean;
  /** Resulting merged file contents for non-conflicting files. */
  mergedFiles: Record<string, string>;
  /** Paths with overlapping incompatible edits or shared contract violations. */
  conflicts: Array<{
    filePath: string;
    reason: 'OVERLAPPING_EDIT' | 'CONTRACT_LOCK_VIOLATION';
    involvedNodeIds: string[];
  }>;
  /** Build or typecheck verification result inside the trial-merge sandbox. */
  buildVerification?: {
    passed: boolean;
    errorOutput?: string;
  };
  /** Recommended DAG MergeResolutionNode spec emitted whenever `clean === false`. */
  recommendedResolutionNode?: {
    nodeType: 'MERGE_RESOLUTION';
    title: string;
    involvedNodeIds: string[];
    conflictFiles: string[];
  };
}
