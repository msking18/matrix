/**
 * @fileoverview Shared TypeScript contracts for Phase 7 (`#7`) Automation & Macros Overhaul.
 */
import type { AgentRole, ProviderId, ThinkingLevel } from './provider.types.ts';

export type WorkflowKind = 'macro' | 'automation';
export type PipelineStepKind = 'shell' | 'mcp' | 'agent' | 'subagent';
export type StepGuard = 'always' | 'on_success' | 'on_fail' | 'on_non_empty';
export type MissedRunPolicy = 'catch_up_once' | 'skip';
export type AutomationIsolationMode = 'read-only' | 'worktree' | 'shared';

export interface AutomationStepDef {
  id: string;
  kind: PipelineStepKind;
  when?: StepGuard;
  command?: string;
  background?: boolean;
  serverId?: string;
  toolName?: string;
  args?: Record<string, unknown>;
  prompt?: string;
  role?: AgentRole;
  provider?: ProviderId;
  modelId?: string;
  thinkingLevel?: ThinkingLevel;
  createReviewTasks?: boolean;
}

export interface WorkflowDefinition {
  id: string;
  name: string;
  kind: WorkflowKind;
  scope: 'global' | 'workspace';
  description: string;
  isolation: AutomationIsolationMode;
  maxBudgetUsd: number;
  maxSteps: number;
  inputPrompt?: string;
  steps: AutomationStepDef[];
  pinned?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AutomationScheduleRecord {
  id: string;
  workspaceId: string;
  workflowId: string;
  name: string;
  cronExpr: string;
  timezone?: string;
  enabled: boolean;
  missedRunPolicy: MissedRunPolicy;
  isolation: AutomationIsolationMode;
  maxBudgetUsd: number;
  lastRunAt: string | null;
  nextRunAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface AutomationInboxRun {
  id: string;
  scheduleId: string | null;
  workspaceId: string;
  workflowId: string;
  workflowName: string;
  status: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'BLOCKED';
  summary: string;
  generatedTaskIds: string[];
  costUsd: number;
  totalTokens: number;
  durationMs: number;
  readAt: string | null;
  startedAt: string;
  completedAt: string | null;
}
