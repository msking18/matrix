/**
 * @fileoverview Typed IPC contracts for Rules CRUD (workspace/global) and
 * Sub-Agent lifecycle, thinking steps, revert, and interactive follow-up chat.
 */
import type { ProviderId } from '../../../../packages/shared-types/src/index.ts';
import type { BackgroundTasksIpcChannelMap } from './background-tasks-contracts.ts';

export { BACKGROUND_TASK_IPC_CHANNELS } from './background-tasks-contracts.ts';
export type { BackgroundTasksIpcChannelMap } from './background-tasks-contracts.ts';

/** Input payload to create or update a workspace or global rule markdown file. */
export interface RuleUpsertInput {
  scope: 'workspace' | 'global';
  slug: string;
  content: string;
}

/** Input payload to delete a workspace or global rule markdown file. */
export interface RuleDeleteInput {
  scope: 'workspace' | 'global';
  slug: string;
}

/** Input payload to read a rule file by path. */
export interface RuleReadInput {
  rulePath: string;
}

/** Response returned when reading a discovered rule file. */
export interface RuleReadResult {
  scope: string;
  sourceName: string;
  slug?: string;
  path: string;
  content: string;
  editable: boolean;
}

/** Compact step log entry emitted during sub-agent execution. */
export interface SubAgentStepLog {
  seq: number;
  kind: 'thought' | 'tool' | 'diff' | 'user' | 'status';
  toolName?: string;
  filePath?: string;
  diffText?: string;
  text: string;
  ok?: boolean;
  createdAt: string;
}

/** Single chat turn view in a sub-agent's interactive transcript. */
export interface SubAgentMessageView {
  role: 'user' | 'assistant';
  content: string;
  reasoningText?: string;
  createdAt: string;
}

/** Serializable view of a running or completed sub-agent delegation run. */
export interface SubAgentRunView {
  subagentId: string;
  parentNodeId: string;
  role: string;
  provider: ProviderId;
  modelId: string;
  apiKeyId?: string | null;
  task: string;
  status: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'ABORTED';
  checkpointId: string;
  editedFiles: string[];
  totalTokens: number;
  costUsd: number;
  summary: string;
  reasoningText: string;
  error?: string;
  reverted: boolean;
  dismissed?: boolean;
  restoredFiles?: string[];
  steps: SubAgentStepLog[];
  messages: SubAgentMessageView[];
  createdAt: string;
  completedAt?: string;
  isolation?: 'shared' | 'worktree';
  worktreePath?: string;
  outputArtifactId?: string;
  isBackground?: boolean;
  fastPath?: boolean;
  parentTurnId?: string;
  batchId?: string;
  budgetUsd?: number | null;
  budgetTokens?: number | null;
  maxSteps?: number;
}

/** Input payload to cancel a running sub-agent and optionally revert its edits. */
export interface SubAgentCancelInput {
  subagentId: string;
  revert?: boolean;
}

/** Result returned after cancelling a sub-agent. */
export interface SubAgentCancelResult {
  ok: boolean;
  subagentId: string;
  cancelled: boolean;
  reverted?: boolean;
  restoredFiles?: string[];
}

/** Input payload to roll back file edits made by a sub-agent checkpoint. */
export interface SubAgentRevertInput {
  subagentId: string;
}

/** Result returned after reverting a sub-agent's workspace edits. */
export interface SubAgentRevertResult {
  ok: boolean;
  subagentId: string;
  checkpointId: string;
  restoredFiles: string[];
  revertedSpans: number;
}

/** Input payload to send a live or follow-up message to a sub-agent. */
export interface SubAgentSendMessageInput {
  subagentId: string;
  prompt: string;
}

/** Result returned after injecting or continuing a sub-agent conversation. */
export interface SubAgentSendMessageResult {
  ok: boolean;
  subagentId: string;
  mode: 'injected' | 'continued';
  run: SubAgentRunView;
}

/** Result returned after dismissing a terminal sub-agent run from the sidebar/store. */
export interface SubAgentDismissResult {
  ok: boolean;
  subagentId: string;
  dismissed: boolean;
}

/** IPC channel definitions for Rules CRUD, Sub-Agent management, and Background Tasks. */
export interface RulesSubagentIpcChannelMap extends BackgroundTasksIpcChannelMap {
  'rules:upsert': { req: RuleUpsertInput; res: { ok: boolean; path: string; slug: string; scope: 'workspace' | 'global' } };
  'rules:delete': { req: RuleDeleteInput; res: { ok: boolean; deleted: boolean; path: string } };
  'rules:read': { req: RuleReadInput; res: RuleReadResult };
  'subagent:list': { req: { parentNodeId?: string; includeTerminal?: boolean } | undefined; res: { runs: SubAgentRunView[] } };
  'subagent:get': { req: { subagentId: string }; res: { run: SubAgentRunView | null } };
  'subagent:cancel': { req: SubAgentCancelInput; res: SubAgentCancelResult };
  'subagent:revert': { req: SubAgentRevertInput; res: SubAgentRevertResult };
  'subagent:sendMessage': { req: SubAgentSendMessageInput; res: SubAgentSendMessageResult };
  'subagent:dismiss': { req: { subagentId: string }; res: SubAgentDismissResult };
}

/** Union of all Rules, Sub-Agent, and Background Task IPC channel names. */
export type RulesSubagentChannel = keyof RulesSubagentIpcChannelMap;

/** Typed client helper surface for Rules/Sub-Agent operations. */
export interface RulesSubagentApi {
  listSubagents(parentNodeId?: string, includeTerminal?: boolean): Promise<{ runs: SubAgentRunView[] }>;
  dismissSubagent(subagentId: string): Promise<SubAgentDismissResult>;
}
