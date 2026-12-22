/**
 * @fileoverview Conversation DAG node/edge and cross-model
 * Cognitive Handoff Packet contracts (`docs/04` & `docs/05`).
 */

import type { AgentRole, ProviderId, ThinkingLevel } from './provider.types.ts';

/** Origin source of a conversation DAG node. */
export type ConversationSource = 'matrix' | 'antigravity' | 'codex' | 'claude-code' | 'generic';

/** Policy controlling whether imported conversation graphs are read-only or directly forkable. */
export type ImportedGraphMode = 'read-only' | 'forkable';

/** Structural role of a node inside the Workspace Conversation DAG. */
export type ConversationNodeType =
  | 'ROOT'
  | 'AGENT_BRANCH'
  | 'ARENA_FORK'
  | 'MERGE_RESOLUTION'
  | 'DEAD_END';

/** Execution state of an individual conversation branch node. */
export type ConversationNodeStatus =
  | 'IDLE'
  | 'RUNNING'
  | 'PAUSED_QUOTA'
  | 'PAUSED_GATE'
  | 'COMPLETED'
  | 'DEAD_END';

/** Edge relationship connecting nodes in the Workspace Conversation DAG. */
export type ConversationEdgeType =
  | 'SEQUENTIAL'
  | 'HOT_SWAP_HANDOFF'
  | 'ARENA_FORK'
  | 'SWARM_MERGE'
  | 'MEMORY_ANCHOR';

/** Persistent node in the interactive Workspace Conversation DAG. */
export interface ConversationNodeRecord {
  /** Unique node identifier. */
  id: string;
  /** Project workspace identifier. */
  projectId: string;
  /** Optional parent conversation node ID. */
  parentNodeId?: string | null;
  /** Structural DAG node kind. */
  nodeType: ConversationNodeType;
  /** Concise node title shown on the graph card. */
  title: string;
  /** Cognitive role executed by this node. */
  role: AgentRole;
  /** Provider currently pinned to this node. */
  activeProvider: ProviderId;
  /** Model ID currently pinned to this node. */
  activeModelId: string;
  /** API key ID used by this node, if cloud-backed. */
  activeApiKeyId?: string | null;
  /** Isolated worktree/workspace directory path for parallel execution. */
  isolatedWorkspacePath?: string | null;
  /** Branch name or VCS change ID associated with the isolated workspace. */
  vcsBranchOrChangeId?: string | null;
  /** Content-addressed pre-turn snapshot hash for instant `<100ms` rollback. */
  checkpointTreeHash?: string | null;
  /** Compiled `<MATRIX_COGNITIVE_HANDOFF>` packet stored upon hot-swap. */
  cognitiveHandoffMd?: string | null;
  /** Linked `.ag-memory-mcp` node IDs (ADRs and dead-ends). */
  memoryNodeIds: string[];
  /** Live execution state of the node. */
  status: ConversationNodeStatus;
  /** ISO-8601 creation timestamp. */
  createdAt: string;
  /** Optional ISO-8601 soft-archive timestamp (`null` when active). */
  archivedAt?: string | null;
  /** Origin source of this conversation node (defaults to `'matrix'`). */
  source?: ConversationSource;
  /** External session/conversation ID for idempotent re-import deduplication. */
  externalId?: string | null;
  /** When `true`, blocks direct turns, rollbacks, and reverts until forked. */
  readOnly?: boolean;
  /** Thinking level persisted for this conversation node. */
  activeThinkingLevel?: ThinkingLevel;
  /** Whether dedicated two-tier Orchestrator planning is enabled for this node. */
  orchestrateEnabled?: boolean;
  /** Per-chat Planner & Sub-Agent model/thinking overrides (falls back to project/global settings when unset). */
  orchestrationOverride?: ChatOrchestrationOverride;
}

/** Per-chat Planner & Sub-Agent model/thinking override stored on conversation nodes and quick chats. */
export interface ChatOrchestrationRoleCfg {
  provider: ProviderId;
  modelId: string;
  apiKeyId?: string;
  thinkingLevel?: ThinkingLevel;
}

export type ChatOrchestrationOverride = {
  orchestrator?: ChatOrchestrationRoleCfg;
  subAgent?: ChatOrchestrationRoleCfg;
} | null;

/** Directed edge linking two nodes in the Feature & Conversation DAG. */
export interface ConversationEdgeRecord {
  /** Unique edge identifier. */
  id: string;
  /** Project workspace identifier. */
  projectId: string;
  /** Source node ID. */
  sourceNodeId: string;
  /** Target node ID. */
  targetNodeId: string;
  /** Relationship kind. */
  edgeType: ConversationEdgeType;
  /** Optional structured edge metadata (e.g., hot-swap reason, cost delta). */
  metadata?: Record<string, unknown>;
  /** ISO-8601 creation timestamp. */
  createdAt: string;
}

/** Deterministic handoff payload synthesized from `.ag-memory-mcp` on model switch. */
export interface CognitiveHandoffPacket {
  /** Active workspace or branch goal and current implementation step. */
  activeGoal: string;
  /** Model being replaced. */
  previousModelId: string;
  /** Target model receiving execution. */
  nextModelId: string;
  /** Why the swap occurred (e.g., `429_QUOTA_FAILOVER`, `MANUAL_HOT_SWAP`). */
  handoffReason: string;
  /** Compact architectural memory summaries hydrated from `.ag-memory-mcp`. */
  hydratedArchitectureSummaries: string[];
  /** Dirty files in current branch alongside anchored file memories. */
  modifiedFilesSummary: string[];
  /** Recorded `.ag-memory-mcp` dead-ends that the incoming model must not repeat. */
  forbiddenDeadEnds: string[];
  /** Exact atomic micro-task to execute next. */
  nextMicroTask: string;
}
