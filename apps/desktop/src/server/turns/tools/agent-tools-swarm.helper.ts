/**
 * @fileoverview Swarm & IPC agent tool execution dispatcher (`spawn_swarm`, `check_swarm`,
 * `cancel_swarm`, `send_agent_message`, `read_artifact`, `read_agent_output`,
 * `resolve_swarm_conflict`, `wait_for_message`).
 */
import type { NormalizedToolCall, ProviderId } from '../../../../../../packages/shared-types/src/index.ts';
import type { AgentMessageKind, SwarmIsolationMode } from '../../../../../../packages/storage/src/index.ts';
import type { SpawnWorkerInput } from '../../swarm/swarm-types.ts';
import type { ToolExecContext } from './agent-tools-executor.ts';
import { clampDelegationBudget } from '../context/budget-telemetry.helper.ts';
import { SWARM_COORDINATOR_TOOLS, SWARM_WORKER_TOOLS } from './agent-tools-swarm-schemas.helper.ts';

export { SWARM_COORDINATOR_TOOLS, SWARM_WORKER_TOOLS };

const VALID_KINDS = new Set<string>(['contract', 'question', 'blocker', 'handoff', 'status']);
const VALID_ISOLATION = new Set<string>(['shared', 'worktree']);
const SWARM_TOOL_NAMES = new Set([
  'spawn_swarm', 'check_swarm', 'cancel_swarm', 'send_agent_message',
  'read_artifact', 'read_agent_output', 'resolve_swarm_conflict', 'wait_for_message',
]);

/** Returns `true` when `name` is handled by the swarm/IPC tool executor. */
export const isSwarmTool = (name: string): boolean => SWARM_TOOL_NAMES.has(name);

const optNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const optStrArr = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.map((x) => String(x)).filter(Boolean) : undefined);
const optIsolation = (v: unknown): SwarmIsolationMode | undefined => (typeof v === 'string' && VALID_ISOLATION.has(v) ? (v as SwarmIsolationMode) : undefined);

function parseWorkers(raw: unknown): SpawnWorkerInput[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('spawn_swarm requires a non-empty "workers" array.');
  return raw.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Each swarm worker must be an object.');
    const w = item as Record<string, unknown>;
    const name = String(w.name ?? '').trim();
    const role = String(w.role ?? '').trim() || 'coder';
    if (!name) throw new Error('Each swarm worker requires a non-empty "name".');
    return {
      ...(typeof w.id === 'string' && w.id.trim() ? { id: w.id.trim() } : {}),
      name,
      role,
      ...(w.taskId !== undefined ? { taskId: w.taskId === null ? null : String(w.taskId) } : {}),
      ...(typeof w.taskPrompt === 'string' ? { taskPrompt: w.taskPrompt } : {}),
      ...(typeof w.systemPrompt === 'string' ? { systemPrompt: w.systemPrompt } : {}),
      ...(optIsolation(w.isolationMode) ? { isolationMode: optIsolation(w.isolationMode) } : {}),
      ...(typeof w.modelId === 'string' && w.modelId.trim() ? { modelId: w.modelId.trim() } : {}),
      ...(typeof w.provider === 'string' && w.provider.trim() ? { provider: w.provider.trim() as ProviderId } : {}),
      ...(typeof w.apiKeyId === 'string' && w.apiKeyId.trim() ? { apiKeyId: w.apiKeyId.trim() } : {}),
      ...(typeof w.isLocalModel === 'boolean' ? { isLocalModel: w.isLocalModel } : {}),
    };
  });
}

/** Dispatches swarm orchestration, selective IPC mailbox, and lossless artifact tools. */
export async function executeSwarmTool(ctx: ToolExecContext, call: NormalizedToolCall): Promise<string> {
  const args = call.arguments ?? {};
  if (call.name === 'wait_for_message') {
    return JSON.stringify({ ok: true, waiting: true, reason: typeof args.reason === 'string' ? args.reason : 'Waiting for message' });
  }
  if (call.name === 'send_agent_message') {
    if (ctx.swarmMailbox) {
      const to = String(args.to ?? '').trim();
      const summary = String(args.summary ?? '').trim();
      if (!to || !summary) throw new Error('send_agent_message requires non-empty "to" and "summary".');
      const rawKind = typeof args.kind === 'string' ? args.kind.trim() : 'status';
      if (!VALID_KINDS.has(rawKind)) throw new Error(`Invalid message kind "${rawKind}".`);
      const res = ctx.swarmMailbox.send({
        projectId: ctx.projectId || 'default',
        workspaceId: ctx.workspaceId,
        swarmId: typeof args.swarmId === 'string' ? args.swarmId : (ctx.swarmId ?? null),
        fromAgentId: ctx.agentId ?? ctx.nodeId ?? 'coordinator',
        fromName: ctx.agentName ?? (ctx.agentId || 'coordinator'),
        to,
        taskId: typeof args.taskId === 'string' ? args.taskId : null,
        kind: rawKind as AgentMessageKind,
        summary,
        artifactIds: optStrArr(args.artifactIds),
        filePaths: optStrArr(args.filePaths),
      });
      return JSON.stringify(res);
    }
    if (ctx.sendAgentMessage) return JSON.stringify(await ctx.sendAgentMessage(args));
    throw new Error('send_agent_message unavailable in this context.');
  }
  if (call.name === 'read_artifact' || call.name === 'read_agent_output') {
    if (!ctx.swarmArtifactStore) throw new Error(`${call.name} unavailable in this context.`);
    const opts = { offset: optNum(args.offset), limit: optNum(args.limit) };
    if (call.name === 'read_artifact') {
      const artifactId = String(args.artifactId ?? '').trim();
      if (!artifactId) throw new Error('read_artifact requires a non-empty artifactId.');
      return JSON.stringify(ctx.swarmArtifactStore.readSlice(artifactId, opts));
    }
    const agentId = String(args.agentId ?? args.workerId ?? '').trim();
    if (!agentId) throw new Error('read_agent_output requires a non-empty agentId.');
    return JSON.stringify(ctx.swarmArtifactStore.readLatestAgentOutput(ctx.projectId || 'default', agentId, opts));
  }
  if (!ctx.swarmOrchestrator) throw new Error(`${call.name} unavailable in this context.`);
  if (call.name === 'spawn_swarm') {
    const title = String(args.title ?? '').trim();
    if (!title) throw new Error('spawn_swarm requires a non-empty "title".');
    const ceiling = ctx.getBudgetCeiling?.() ?? ctx.getUsageAndBudget?.().userCeilings;
    let budgetUsd: number | null = optNum(args.budgetUsd) ?? null;
    let budgetTokens: number | undefined = optNum(args.budgetTokens);
    let clampedInfo: { clamped: boolean; reasons: string[] } | undefined;
    if (ceiling) {
      const clamped = clampDelegationBudget({ budgetUsd, budgetTokens }, ceiling);
      if (clamped.exhausted) {
        return JSON.stringify({ ok: false, error: 'User budget ceiling is exhausted; cannot spawn swarm.' });
      }
      budgetUsd = clamped.applied.budgetUsd;
      budgetTokens = clamped.applied.budgetTokens ?? undefined;
      if (clamped.clamped) clampedInfo = { clamped: true, reasons: clamped.reasons };
    }
    const swarm = await ctx.swarmOrchestrator.spawnSwarm({
      projectId: ctx.projectId || 'default',
      parentNodeId: ctx.nodeId ?? null,
      title,
      description: typeof args.description === 'string' ? args.description : undefined,
      isolationMode: optIsolation(args.isolationMode),
      budgetUsd,
      budgetTokens,
      maxConcurrentWorkers: optNum(args.maxConcurrentWorkers),
      contractLockFiles: optStrArr(args.contractLockFiles),
      workers: parseWorkers(args.workers),
      ...(ctx.workerDefaultModel ? { defaultProvider: ctx.workerDefaultModel.provider, defaultModelId: ctx.workerDefaultModel.modelId, ...(ctx.workerDefaultModel.apiKeyId !== undefined ? { defaultApiKeyId: ctx.workerDefaultModel.apiKeyId } : {}) } : {}),
    });
    return JSON.stringify({ ok: true, swarmId: swarm.session.id, status: swarm.session.status, session: swarm.session, workers: swarm.workers, ...(clampedInfo ?? {}) });
  }
  if (call.name === 'check_swarm') {
    const swarmId = typeof args.swarmId === 'string' ? args.swarmId.trim() : '';
    if (!swarmId) {
      const swarms = ctx.swarmOrchestrator.listSwarms(ctx.nodeId);
      return JSON.stringify({ ok: true, count: swarms.length, swarms });
    }
    const swarm = ctx.swarmOrchestrator.getSwarm(swarmId);
    if (!swarm) return JSON.stringify({ ok: false, error: `Swarm "${swarmId}" not found.` });
    return JSON.stringify({ ok: true, swarmId: swarm.session.id, status: swarm.session.status, session: swarm.session, workers: swarm.workers });
  }
  if (call.name === 'cancel_swarm') {
    const swarmId = String(args.swarmId ?? '').trim();
    if (!swarmId) throw new Error('cancel_swarm requires a non-empty swarmId.');
    return JSON.stringify({ ...(await ctx.swarmOrchestrator.cancelSwarm(swarmId)), swarmId });
  }
  if (call.name === 'resolve_swarm_conflict') {
    const swarmId = String(args.swarmId ?? '').trim();
    const strategy = String(args.strategy ?? '').trim();
    if (!swarmId || (strategy !== 'manual' && strategy !== 'agent')) {
      throw new Error('resolve_swarm_conflict requires swarmId and strategy ("manual" | "agent").');
    }
    const swarm = await ctx.swarmOrchestrator.resolveConflict(swarmId, {
      strategy,
      instructions: typeof args.instructions === 'string' ? args.instructions : undefined,
    });
    return JSON.stringify({ ok: true, swarmId: swarm.session.id, status: swarm.session.status, session: swarm.session, workers: swarm.workers });
  }
  throw new Error(`Unknown swarm tool "${call.name}".`);
}
