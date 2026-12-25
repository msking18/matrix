/**
 * @fileoverview VCS-agnostic code provenance, AST attribution, and Code Survival ROI
 * reporting contracts (`docs/03` & `docs/04`).
 */

import type { AgentRole, ProviderId } from './provider.types.ts';

/** Author classification for a tracked line or AST span. */
export type AuthorType = 'LLM' | 'HUMAN' | 'MIXED_REFACTOR';

/** Lifecycle status of a provenance span relative to commits and edits. */
export type ProvenanceStatus = 'DIRTY' | 'COMMITTED' | 'OVERWRITTEN' | 'REVERTED';

/** Supported version control backends for workspace isolation and provenance persistence. */
export type VCSKind = 'git' | 'jj' | 'hg' | 'svn' | 'directory-fallback';

/** Line- and AST-anchored code attribution record stored in `matrix.db`. */
export interface ProvenanceSpanRecord {
  /** Unique span identifier. */
  id: string;
  /** Project workspace identifier. */
  projectId: string;
  /** Originating DAG conversation node identifier. */
  conversationNodeId: string;
  /** Originating execution turn identifier. */
  turnId: string;
  /** Normalized workspace-relative file path. */
  filePath: string;
  /** 1-based inclusive starting line number. */
  startLine: number;
  /** 1-based inclusive ending line number. */
  endLine: number;
  /** Optional Tree-sitter AST symbol path (e.g., `AuthService.validateToken`). */
  astSymbolPath?: string | null;
  /** Rolling SHA-256 hashes per trimmed line for shift-resilient tracking. */
  lineContentHashes: string[];
  /** Author category (`LLM`, `HUMAN`, `MIXED_REFACTOR`). */
  authorType: AuthorType;
  /** Provider family if authored by an LLM. */
  provider?: ProviderId | null;
  /** Model originally requested before any dynamic routing swap. */
  requestedModelId?: string | null;
  /** Actual resolved model ID that authored this span. */
  modelId?: string | null;
  /** Actual compute host when routed via OpenRouter (e.g., `AWS Bedrock`). */
  upstreamProvider?: string | null;
  /** API key ID charged for generating this span. */
  apiKeyId?: string | null;
  /** Linked `.ag-memory-mcp` ADR/decision node IDs. */
  memoryNodeIds: string[];
  /** Attributed USD cost for generating this span. */
  costUsd: number;
  /** Current commit/edit status of the span. */
  status: ProvenanceStatus;
  /** VCS commit/revision identifier populated upon commit. */
  vcsRevisionId?: string | null;
  /** ISO-8601 creation timestamp. */
  createdAt: string;
}

/** Portable provenance manifest persisted to Git Notes (`refs/notes/matrix`) or `.matrix/provenance.jsonl`. */
export interface ProvenanceCommitManifest {
  /** Schema version identifier for forward compatibility. */
  schemaVersion: '1.0';
  /** Commit SHA, Jujutsu change ID, Mercurial node, or SVN revision. */
  revisionId: string;
  /** ISO-8601 timestamp when provenance was persisted. */
  committedAt: string;
  /** Total attributed USD cost across all spans in this revision. */
  totalAttributedCostUsd: number;
  /** Spans committed in this revision. */
  spans: ProvenanceSpanRecord[];
}

/** Atomic usage ledger entry persisted for FinOps analytics and Code Survival ROI. */
export interface UsageLedgerRecord {
  /** Unique ledger row ID. */
  id: string;
  /** ISO-8601 UTC timestamp. */
  timestamp: string;
  /** `YYYY-MM-DD` rollup partition. */
  dateDay: string;
  /** `YYYY-MM` rollup partition. */
  dateMonth: string;
  /** Project identifier. */
  projectId: string;
  /** Originating conversation DAG node ID. */
  conversationNodeId: string;
  /** API key record ID, or `null` for keyless local runtimes. */
  apiKeyId: string | null;
  /** Provider ID. */
  provider: ProviderId;
  /** Requested model ID. */
  requestedModelId: string;
  /** Resolved model ID. */
  modelId: string;
  /** Upstream host name if routed. */
  upstreamProvider?: string | null;
  /** Provider generation ID for cost verification. */
  providerGenerationId?: string | null;
  /** True when OpenRouter or SmartRouter swapped models. */
  wasModelSwapped: boolean;
  /** Execution role. */
  role: AgentRole;
  /** Native input token count. */
  inputTokens: number;
  /** Native output token count. */
  outputTokens: number;
  /** Prompt cache read tokens. */
  cachedReadTokens: number;
  /** Prompt cache write tokens. */
  cachedWriteTokens: number;
  /** Thinking/reasoning tokens. */
  reasoningTokens: number;
  /** Total tokens. */
  totalTokens: number;
  /** Input-side USD cost (uncached + cached read/write). */
  inputCostUsd?: number;
  /** Output-side USD cost (output + reasoning). */
  outputCostUsd?: number;
  /** Provider-reported prompt cache discount/savings in USD. */
  cacheDiscountUsd?: number;
  /** Total USD cost. */
  costUsd: number;
  /** Total latency in milliseconds. */
  latencyMs: number;
  /** True when the turn belongs to a reverted dead-end branch. */
  wasDeadEnd: boolean;
}

/** Model-level efficiency metric joining spend against surviving codebase lines. */
export interface CodeSurvivalRoiReport {
  /** Resolved model identifier. */
  modelId: string;
  /** Total USD spent on this model within scope. */
  totalSpendUsd: number;
  /** Total tokens consumed within scope. */
  totalTokens: number;
  /** Total lines generated across all spans (`DIRTY` + `COMMITTED` + `OVERWRITTEN` + `REVERTED`). */
  totalGeneratedLines: number;
  /** Lines still surviving (`DIRTY` or `COMMITTED`). */
  survivingLines: number;
  /** Ratio (`0.0` to `1.0`) of generated lines that survived without being overwritten/reverted. */
  survivalRate: number;
  /** Effective USD cost per surviving line (`null` if zero surviving lines). */
  costPerSurvivingLineUsd: number | null;
  /** Fraction (`0.0` to `1.0`) of total spend burned inside dead-end branches. */
  deadEndWasteRatio: number;
}
