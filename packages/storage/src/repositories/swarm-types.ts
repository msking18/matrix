/**
 * @fileoverview Type definitions for Swarm sessions, workers, IPC envelopes,
 * and lossless agent artifacts.
 */

export type SwarmStatus = 'RUNNING' | 'CONFLICT' | 'COMPLETED' | 'FAILED' | 'ABORTED';

export type SwarmWorkerStatus = 'QUEUED' | 'RUNNING' | 'WAITING' | 'PAUSED' | 'COMPLETED' | 'FAILED' | 'ABORTED';

export type SwarmIsolationMode = 'shared' | 'worktree';

export type AgentMessageKind = 'contract' | 'question' | 'blocker' | 'handoff' | 'status';

export type AgentArtifactKind = 'output' | 'diff' | 'reasoning' | 'tool_log' | 'contract' | 'merge_report';

export interface SwarmSessionRecord {
  id: string;
  projectId: string;
  parentNodeId: string | null;
  title: string;
  description: string;
  status: SwarmStatus;
  isolationMode: SwarmIsolationMode;
  budgetUsd: number | null;
  budgetTokens: number | null;
  spentUsd: number;
  spentTokens: number;
  maxConcurrentWorkers: number;
  contractLockJson: string | null;
  mergeReportJson: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface CreateSwarmSessionInput {
  id?: string;
  projectId: string;
  parentNodeId?: string | null;
  title: string;
  description?: string;
  status?: SwarmStatus;
  isolationMode?: SwarmIsolationMode;
  budgetUsd?: number | null;
  budgetTokens?: number | null;
  spentUsd?: number;
  spentTokens?: number;
  maxConcurrentWorkers?: number;
  contractLockJson?: string | null;
  mergeReportJson?: string | null;
}

export interface SwarmWorkerRecord {
  id: string;
  swarmId: string;
  name: string;
  role: string;
  status: SwarmWorkerStatus;
  isolationMode: SwarmIsolationMode;
  taskId: string | null;
  worktreePath: string | null;
  vcsBranch: string | null;
  baseRevisionId: string | null;
  editedFiles: string[];
  totalTokens: number;
  costUsd: number;
  outputArtifactId: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface CreateSwarmWorkerInput {
  id?: string;
  swarmId: string;
  name: string;
  role: string;
  status?: SwarmWorkerStatus;
  isolationMode?: SwarmIsolationMode;
  taskId?: string | null;
  worktreePath?: string | null;
  vcsBranch?: string | null;
  baseRevisionId?: string | null;
  editedFiles?: string[];
  totalTokens?: number;
  costUsd?: number;
  outputArtifactId?: string | null;
  error?: string | null;
}

export interface AgentMessageRecord {
  id: string;
  projectId: string;
  swarmId: string | null;
  fromAgentId: string;
  fromName: string;
  toTarget: string;
  taskId: string | null;
  kind: AgentMessageKind;
  summary: string;
  artifactIds: string[];
  filePaths: string[];
  roundNumber: number;
  deliveredTo: string[];
  createdAt: string;
}

export interface CreateAgentMessageInput {
  id?: string;
  projectId: string;
  swarmId?: string | null;
  fromAgentId: string;
  fromName: string;
  toTarget: string;
  taskId?: string | null;
  kind: AgentMessageKind;
  summary: string;
  artifactIds?: string[];
  filePaths?: string[];
  roundNumber?: number;
  deliveredTo?: string[];
}

export interface AgentArtifactRecord {
  id: string;
  projectId: string;
  swarmId: string | null;
  ownerAgentId: string;
  kind: AgentArtifactKind;
  title: string;
  content: string;
  byteLength: number;
  sha256: string;
  createdAt: string;
}

export interface CreateAgentArtifactInput {
  id?: string;
  projectId: string;
  swarmId?: string | null;
  ownerAgentId: string;
  kind: AgentArtifactKind;
  title: string;
  content: string;
}
