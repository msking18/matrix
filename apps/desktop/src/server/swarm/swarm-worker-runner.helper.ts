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
import { PROJECT_TOOLS } from '../turns/agent-tools-defs.ts';
import { SWARM_COORDINATOR_TOOLS, SWARM_WORKER_TOOLS as WORKER_SWARM_TOOLS } from '../turns/agent-tools-swarm.helper.ts';
import type { SwarmIpcEnvelope } from './swarm-ipc-mailbox.ts';
import type { SwarmToolExecContext, SwarmWorkerRunParams } from './swarm-types.ts';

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

/** Builds a mode-scoped `ToolExecContext` pinned to the worker's worktree and shared memory root. */
export function buildWorkerToolContext(params: SwarmWorkerRunParams): SwarmToolExecContext {
  return {
    mode: 'project',
    workspaceDir: params.worktreePath ?? params.workspaceDir,
    worktreePath: params.worktreePath ?? null,
    memoryWorkspaceDir: params.workspaceDir,
    projectId: params.session.projectId,
    nodeId: params.worker.id,
    checkpointId: `swarm-${params.worker.id}`,
    provider: params.provider,
    modelId: params.modelId,
    provRepo: params.provRepo,
    tasksRepo: params.tasksRepo ?? undefined,
    eventBus: params.eventBus,
    swarmMailbox: params.mailbox,
    swarmArtifactStore: params.artifactStore,
    agentId: params.worker.id,
    agentName: params.worker.name,
    swarmId: params.session.id,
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
