/**
 * @fileoverview Helper utilities for SwarmWorkerRunner: role normalization,
 * metering cost calculation, tool definitions, ToolExecContext construction,
 * and `<turn_context>` delta formatting.
 */
import { calculateTurnCost, getModelPricing } from '../../../../../packages/metering/src/index.ts';
import type {
  AgentRole,
  NormalizedTokenUsage,
  NormalizedToolDefinition,
  ProviderId,
} from '../../../../../packages/shared-types/src/index.ts';
import type { SwarmRepository, WorkspaceTasksRepository } from '../../../../../packages/storage/src/index.ts';
import type { MatrixEvent } from '../daemon/daemon-event-bus.ts';
import { PROJECT_TOOLS } from '../turns/tools/agent-tools-defs.ts';
import { SWARM_COORDINATOR_TOOLS, SWARM_WORKER_TOOLS as WORKER_SWARM_TOOLS } from '../turns/tools/agent-tools-swarm.helper.ts';
import type { SwarmIpcEnvelope } from './swarm-ipc-mailbox.ts';
import type { SwarmToolExecContext, SwarmWorkerRunParams } from './swarm-types.ts';
import type { SwarmWorkerRunner } from './swarm-worker-runner.ts';

const VALID_ROLES = new Set<AgentRole>(['planner', 'coder', 'reviewer', 'router', 'cli-passthrough']);

const EXCLUDED_FROM_WORKER = new Set(SWARM_COORDINATOR_TOOLS.map((t) => t.name));

export const SWARM_WORKER_TOOLS: NormalizedToolDefinition[] = [
  ...PROJECT_TOOLS.filter((t) => !EXCLUDED_FROM_WORKER.has(t.name)),
  ...WORKER_SWARM_TOOLS,
];

/** Normalizes arbitrary worker role labels into strict `AgentRole` literals. */
export function normalizeAgentRole(role: string): AgentRole {
  return VALID_ROLES.has(role as AgentRole) ? (role as AgentRole) : 'coder';
}

/** Returns true when `taskId` has any blocker not in `completed` or `skipped` status. */
export function hasIncompleteBlockers(tasksRepo: WorkspaceTasksRepository, taskId: string): boolean {
  const task = tasksRepo.getTaskById(taskId);
  return Boolean(task?.blockedBy?.some((bid) => !['completed', 'skipped'].includes(tasksRepo.getTaskById(bid)?.status ?? '')));
}

/** Filters `task.updated` events by workspace/project and wakes unblocked WAITING runners. */
export function handleSwarmTaskUpdated(params: {
  evt: MatrixEvent;
  projectId: string;
  workspaceId?: string;
  tasksRepo?: WorkspaceTasksRepository | null;
  swarmRepo: SwarmRepository;
  runners: Map<string, SwarmWorkerRunner>;
}): void {
  const { evt, projectId, workspaceId, tasksRepo, swarmRepo, runners } = params;
  if (!tasksRepo) return;
  if (workspaceId && evt.workspaceId && evt.workspaceId !== workspaceId) return;
  const evtProjectId = typeof evt.payload?.projectId === 'string' ? evt.payload.projectId : undefined;
  if (evtProjectId && evtProjectId !== projectId) return;
  const action = typeof evt.payload?.action === 'string' ? evt.payload.action : undefined;
  const rawId = evt.payload?.taskId ?? (evt.payload?.task as { id?: string } | undefined)?.id;
  const taskId = typeof rawId === 'string' && rawId ? rawId : undefined;
  if (!taskId && action !== 'set' && action !== 'set_tasks') return;

  const updatedTask = taskId ? tasksRepo.getTaskById(taskId) : null;
  for (const [workerId, runner] of runners.entries()) {
    if (runner.status !== 'WAITING' || runner.waitingFor !== 'task_blocked') continue;
    const w = swarmRepo.getWorker(workerId);
    const t = w?.taskId ? tasksRepo.getTaskById(w.taskId) : null;
    if (t && !hasIncompleteBlockers(tasksRepo, t.id)) {
      const detail = updatedTask
        ? `Dependency "${updatedTask.title}" (${updatedTask.id}) is ${updatedTask.status}; task "${t.title}" (${t.id}) is ready.`
        : `Task "${t.title}" (${t.id}) is ready.`;
      runner.receiveTaskUpdate(detail);
      runner.wake('task_ready');
    }
  }
}

/** Builds a mode-scoped `ToolExecContext` pinned to the worker's worktree and shared memory root. */
export function buildWorkerToolContext(params: SwarmWorkerRunParams): SwarmToolExecContext {
  return {
    mode: 'project',
    workspaceDir: params.worktreePath ?? params.workspaceDir,
    worktreePath: params.worktreePath ?? null,
    memoryWorkspaceDir: params.workspaceDir,
    workspaceId: params.workspaceId,
    projectId: params.session.projectId,
    nodeId: params.worker.id,
    runId: `swarm-worker-${params.worker.id}`,
    checkpointId: `swarm-${params.worker.id}`,
    provider: params.provider,
    modelId: params.modelId,
    provRepo: params.provRepo,
    tasksRepo: params.tasksRepo ?? undefined,
    eventBus: params.eventBus,
    fileLeaseGuard: params.fileLeaseGuard,
    swarmMailbox: params.mailbox,
    swarmArtifactStore: params.artifactStore,
    agentId: params.worker.id,
    agentName: params.worker.name,
    swarmId: params.session.id,
    swarmParentNodeId: params.session.parentNodeId ?? undefined,
    isSharedTree: params.worker.isolationMode === 'shared',
    signal: params.signal,
  };
}

/** Computes incremental token count and USD spend using exact provider cost or `@matrix/metering`. */
export function computeUsageDelta(
  usage: Partial<NormalizedTokenUsage>,
  provider: ProviderId,
  modelId: string,
  isFreeTier = false,
): { deltaTokens: number; deltaUsd: number } {
  const inputTokens = usage.inputTokens ?? 0;
  const outputTokens = usage.outputTokens ?? 0;
  const cachedReadTokens = usage.cachedReadTokens ?? 0;
  const cachedWriteTokens = usage.cachedWriteTokens ?? 0;
  const reasoningTokens = usage.reasoningTokens ?? 0;
  const deltaTokens = usage.totalTokens ?? (inputTokens + outputTokens + cachedReadTokens + cachedWriteTokens + reasoningTokens);

  let deltaUsd = 0;
  if (typeof usage.exactCostUsd === 'number' && Number.isFinite(usage.exactCostUsd) && usage.exactCostUsd > 0) {
    deltaUsd = usage.exactCostUsd;
  } else if (!isFreeTier) {
    const pricing = getModelPricing(provider, usage.resolvedModelId ?? modelId);
    deltaUsd = calculateTurnCost(
      { inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, reasoningTokens },
      pricing,
      { singleRequest: true },
    ).costUsd;
  }
  return { deltaTokens, deltaUsd };
}

/** Drains queued IPC, human, and task update notifications into a `<turn_context>` block. */
export function drainRunnerContextDeltas(
  pendingIpc: SwarmIpcEnvelope[],
  pendingHuman: string[],
  pendingTask: string[],
): string {
  const parts: string[] = [];
  if (pendingIpc.length > 0) {
    const msgs = pendingIpc.splice(0, pendingIpc.length);
    parts.push('### Incoming IPC:\n' + msgs.map((m) => `- [${m.kind}] from ${m.fromName}: ${m.summary}`).join('\n'));
  }
  if (pendingHuman.length > 0) {
    const msgs = pendingHuman.splice(0, pendingHuman.length);
    parts.push('### Human Instructions:\n' + msgs.map((h) => `- ${h}`).join('\n'));
  }
  if (pendingTask.length > 0) {
    const msgs = pendingTask.splice(0, pendingTask.length);
    parts.push('### Task Updates:\n' + msgs.map((t) => `- ${t}`).join('\n'));
  }
  return parts.join('\n\n');
}
