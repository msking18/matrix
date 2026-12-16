/**
 * @fileoverview Shared types for Matrix Stage 1 local 10-task benchmark suite.
 */

export interface BenchTaskSpec {
  id: string;
  title: string;
  category: string;
  difficulty: 'easy' | 'medium' | 'hard';
  prompt: string;
  verifyCommand?: string;
}

export interface ModelTarget {
  provider: string;
  modelId: string;
  label: string;
}

export interface TrajectoryMetrics {
  status: string;
  resolvedModelId?: string;
  steps: number;
  toolCalls: number;
  failedToolCalls: number;
  remindersFired: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
  error?: string;
}

export interface TaskRunResult {
  taskId: string;
  category: string;
  modelLabel: string;
  provider: string;
  modelId: string;
  passed: boolean;
  timedOut: boolean;
  durationMs: number;
  verifyExitCode: number | null;
  verifyOutput: string;
  trajectory: TrajectoryMetrics;
}

export interface BenchRunSummary {
  runId: string;
  startedAt: string;
  finishedAt: string;
  dryRun: boolean;
  models: ModelTarget[];
  taskIds: string[];
  results: TaskRunResult[];
}
