/**
 * @fileoverview Public barrel exports for `@matrix/vcs-provenance` (F-09, F-10, ADR D3, ADR D12).
 */

export type {
  AstSymbolRange,
  IsolatedWorkspaceHandle,
  MergeResult,
  SwarmContractLock,
  TrialMergeBranchInput,
  TrialMergeReport,
  VCSAdapter,
  VcsCommandResult,
  VcsCommandRunner,
} from './vcs-types.ts';

export {
  computeLineContentHash,
  createProvenanceSpansFromEdit,
  extractAstSymbols,
  findEnclosingSymbol,
} from './ast-line-tracker.ts';
export type { CreateProvenanceSpanParams } from './ast-line-tracker.ts';

export { reconcileSpansAfterFileEdit } from './span-reconciler.ts';
export type { EditAuthorAttribution } from './span-reconciler.ts';

export {
  execVcsRunner,
  GitProvenanceAdapter,
  JujutsuProvenanceAdapter,
} from './adapters/git-jj.adapter.ts';

export {
  detectVcsAdapter,
  MercurialProvenanceAdapter,
  SvnProvenanceAdapter,
  UniversalSidecarAdapter,
} from './adapters/hg-svn-fallback.adapter.ts';

export { SwarmMergeReconciler } from './swarm-merge-reconciler.ts';

export {
  computeRepositoryAttributionSummary,
  getFileBlameLines,
} from './provenance-analytics.ts';
export type {
  BlameLineEntry,
  RepositoryAttributionSummary,
} from './provenance-analytics.ts';

export { deduplicateActiveSpanLines } from './span-dedup.ts';
export type { DedupedFileOwnership, DeduplicatedSpanLines } from './span-dedup.ts';

export { normalizeProvenancePath, provenancePathKey } from './path-normalize.helper.ts';
