/**
 * @fileoverview Type definitions for Swarm Orchestrator, dispatch scheduling,
 * and worker runner execution loops.
 */
import type {
  HardwareSnapshot,
  LLMProviderAdapter,
  NormalizedToolCall,
  NormalizedToolDefinition,
  ProviderId,
} from '../../../../../packages/shared-types/src/index.ts';
import type {
  ProvenanceRepository, SwarmIsolationMode, SwarmRepository,
  SwarmSessionRecord, SwarmWorkerRecord, SwarmWorkerStatus, WorkspaceTasksRepository,
} from '../../../../../packages/storage/src/index.ts';
import type { DaemonEventBus } from '../daemon/daemon-event-bus.ts';
import type { ToolExecContext } from '../turns/tools/agent-tools-executor.ts';
import type { FileLeaseGuard } from '../turns/guards/file-lease-guard.ts';
import type { SwarmAdmissionGuard } from './swarm-admission.helper.ts';
import type { SwarmArtifactStore } from './swarm-artifact-store.ts';
import type { SwarmIpcMailbox } from './swarm-ipc-mailbox.ts';
import type { SwarmWorktreeCoordinator } from './swarm-worktree-coordinator.ts';

export interface SwarmSnapshot {
  session: SwarmSessionRecord;
  workers: SwarmWorkerRecord[];
}

export interface SpawnWorkerInput {
  id?: string;
  name: string;
  role: string;
  taskId?: string | null;
  isolationMode?: SwarmIsolationMode;
  systemPrompt?: string;
  taskPrompt?: string;
  modelId?: string;
  provider?: ProviderId;
  apiKeyId?: string | null;
  isLocalModel?: boolean;
}

export interface SpawnSwarmInput {
  id?: string;
  projectId: string;
  parentNodeId?: string | null;
  title: string;
  description?: string;
  isolationMode?: SwarmIsolationMode;
  budgetUsd?: number | null;
  budgetTokens?: number | null;
  maxConcurrentWorkers?: number;
  contractLockFiles?: string[];
  defaultProvider?: ProviderId;
  defaultModelId?: string;
  defaultApiKeyId?: string | null;
  defaultMaxOutputTokens?: number;
  getDefaultSwarmBudgetTokens?: () => number | null;
  workers: SpawnWorkerInput[];
  hardwareSnapshot?: HardwareSnapshot;
}

export interface ResolveConflictInput {
  strategy: 'manual' | 'agent';
  instructions?: string;
}

export type SwarmToolExecContext = ToolExecContext & { worktreePath?: string | null };

export type SwarmToolExecutor = (
  ctx: SwarmToolExecContext,
  call: NormalizedToolCall,
) => Promise<{
  output: string;
  diffText?: string;
  editedFile?: string;
}>;

export interface SwarmOrchestratorDeps {
  projectId: string;
  workspaceDir: string;
  workspaceId?: string;
  defaultProvider?: ProviderId;
  defaultModelId?: string;
  defaultApiKeyId?: string | null;
  defaultMaxOutputTokens?: number;
  getDefaultSwarmBudgetTokens?: () => number | null;
  swarmRepo: SwarmRepository;
  tasksRepo?: WorkspaceTasksRepository | null;
  provRepo?: ProvenanceRepository;
  artifactStore?: SwarmArtifactStore;
  mailbox?: SwarmIpcMailbox;
  worktreeCoordinator?: SwarmWorktreeCoordinator;
  fileLeaseGuard?: FileLeaseGuard;
  stopScopedProcesses?: (worktreePath: string) => Promise<void> | void;
  eventBus: DaemonEventBus;
  admissionGuard?: SwarmAdmissionGuard;
  tools?: NormalizedToolDefinition[];
  resolveAdapter?: (provider: ProviderId, activeApiKeyId?: string | null) => Promise<{
    adapter?: LLMProviderAdapter;
    apiKeyId: string | null;
    isFreeTier?: boolean;
  }>;
  executeTool?: SwarmToolExecutor;
}

export interface SwarmWorkerRunParams {
  session: SwarmSessionRecord;
  worker: SwarmWorkerRecord;
  systemPrompt?: string;
  taskPrompt?: string;
  workspaceDir: string;
  worktreePath?: string | null;
  workspaceId?: string;
  swarmRepo: SwarmRepository;
  tasksRepo?: WorkspaceTasksRepository | null;
  provRepo?: ProvenanceRepository;
  artifactStore?: SwarmArtifactStore;
  mailbox?: SwarmIpcMailbox;
  fileLeaseGuard?: FileLeaseGuard;
  eventBus: DaemonEventBus;
  admissionGuard: SwarmAdmissionGuard;
  tools?: NormalizedToolDefinition[];
  modelId?: string;
  provider?: ProviderId;
  apiKeyId?: string | null;
  maxOutputTokens?: number;
  syncUpstreamFiles?: () => Promise<string[]>;
  resolveAdapter?: SwarmOrchestratorDeps['resolveAdapter'];
  executeTool?: SwarmToolExecutor;
  signal?: AbortSignal;
  onStatusChange?: (status: SwarmWorkerStatus) => void;
  onSpend?: (deltaUsd: number, deltaTokens: number) => void;
  onComplete?: (worker: SwarmWorkerRecord) => void;
}
