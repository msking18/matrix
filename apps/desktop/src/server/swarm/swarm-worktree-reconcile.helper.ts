/**
 * @fileoverview Worktree reconciliation and manual/agent conflict resolution helpers.
 */
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import type { ChatMessage, NormalizedToolCall, ProviderId } from '../../../../../packages/shared-types/src/index.ts';
import type { ProvenanceRepository, SwarmRepository, SwarmSessionRecord } from '../../../../../packages/storage/src/index.ts';
import type { DaemonEventBus } from '../daemon/daemon-event-bus.ts';
import type { ToolExecContext } from '../turns/tools/agent-tools-executor.ts';
import { collectSwarmWorktrees } from './swarm-orchestrator-control.helper.ts';
import type { ResolveConflictInput, SwarmOrchestratorDeps, SwarmSnapshot } from './swarm-types.ts';
import { computeUsageDelta, SWARM_WORKER_TOOLS } from './swarm-worker-runner.helper.ts';
import type { SwarmReconcileResult, SwarmWorkerWorktree, SwarmWorktreeCoordinator } from './swarm-worktree-coordinator.ts';

export async function reconcileSwarmOnCompletion(params: {
  swarmId: string; projectId: string; workspaceDir: string; workspaceId?: string; contractLockJson: string | null;
  workers: SwarmWorkerWorktree[]; coordinator: SwarmWorktreeCoordinator;
  swarmRepo: SwarmRepository; eventBus: DaemonEventBus; provRepo?: ProvenanceRepository;
  stopScopedProcesses?: (worktreePath: string) => Promise<void> | void;
}): Promise<SwarmReconcileResult> {
  const wsMeta = params.workspaceId ? { workspaceId: params.workspaceId } : {};
  const contractLockFiles = params.contractLockJson ? (JSON.parse(params.contractLockJson) as string[]) : [];
  const result = await params.coordinator.reconcileAndApply({
    workspaceDir: params.workspaceDir, projectId: params.projectId, swarmId: params.swarmId,
    workers: params.workers, contractLockFiles, provRepo: params.provRepo,
    stopScopedProcesses: params.stopScopedProcesses,
  });

  if (result.status === 'CONFLICT') {
    params.swarmRepo.updateSession(params.swarmId, { status: 'CONFLICT', mergeReportJson: JSON.stringify(result.report) });
    params.eventBus.publish({ topic: 'swarm.updated', source: 'swarm-orchestrator', ...wsMeta, payload: { swarmId: params.swarmId, status: 'CONFLICT' } });
    params.eventBus.publish({ topic: 'swarm.conflict', source: 'swarm-orchestrator', ...wsMeta, payload: { swarmId: params.swarmId, conflicts: result.conflictFiles } });
  } else {
    const hasFailedWorkers = params.swarmRepo.listWorkers(params.swarmId).some((w) => w.status === 'FAILED');
    const finalStatus = hasFailedWorkers ? 'FAILED' : 'COMPLETED';
    params.swarmRepo.updateSession(params.swarmId, { status: finalStatus, mergeReportJson: JSON.stringify(result.report), completedAt: new Date().toISOString() });
    params.eventBus.publish({ topic: 'swarm.updated', source: 'swarm-orchestrator', ...wsMeta, payload: { swarmId: params.swarmId, status: finalStatus, appliedFiles: result.appliedFiles } });
    if (finalStatus === 'COMPLETED') {
      params.eventBus.publish({ topic: 'swarm.completed', source: 'swarm-orchestrator', ...wsMeta, payload: { swarmId: params.swarmId, appliedFiles: result.appliedFiles } });
    }
  }
  return result;
}

async function runAgentConflictPass(params: {
  session: SwarmSessionRecord; conflictFiles: string[]; instructions?: string;
  preserved: SwarmWorkerWorktree[]; deps: SwarmOrchestratorDeps;
  defaultProvider?: ProviderId; defaultModelId?: string; defaultApiKeyId?: string | null;
}): Promise<void> {
  const { session, conflictFiles, instructions, preserved, deps } = params;
  if (!deps.resolveAdapter) return;
  const provider = params.defaultProvider ?? deps.defaultProvider ?? 'gemini';
  const modelId = params.defaultModelId ?? deps.defaultModelId ?? 'gemini-2.5-flash';
  const resolved = await deps.resolveAdapter(provider, params.defaultApiKeyId ?? deps.defaultApiKeyId ?? null);
  const adapter = resolved?.adapter;
  if (!adapter?.chatStream) return;

  const fileSections: string[] = [];
  for (const rel of conflictFiles) {
    const rootPath = path.join(deps.workspaceDir, rel);
    const rootText = existsSync(rootPath) ? await fs.readFile(rootPath, 'utf8') : '(missing)';
    const wtTexts = await Promise.all(preserved.map(async (wt) => {
      const p = path.join(wt.worktreePath, rel);
      const txt = existsSync(p) ? await fs.readFile(p, 'utf8') : '(missing)';
      return `--- ${wt.workerName} (${wt.branch}) ---\n${txt}`;
    }));
    fileSections.push(`## ${rel}\n--- root ---\n${rootText}\n${wtTexts.join('\n')}`);
  }

  const messages: ChatMessage[] = [
    { role: 'system', content: 'You are a merge conflict resolver. Resolve the conflicts cleanly using file tools.', cacheBreakpoint: true },
    { role: 'user', content: `Instructions: ${instructions ?? 'Resolve conflicts cleanly.'}\nConflicts: ${conflictFiles.join(', ')}\n\n${fileSections.join('\n\n')}` },
  ];
  const tools = deps.tools ?? (deps.executeTool ? SWARM_WORKER_TOOLS : []);
  const toolCtx: ToolExecContext = {
    mode: 'project', workspaceDir: deps.workspaceDir, memoryWorkspaceDir: deps.workspaceDir, workspaceId: deps.workspaceId,
    projectId: deps.projectId, nodeId: session.id, checkpointId: `swarm-resolve-${session.id}`,
    provRepo: deps.provRepo, tasksRepo: deps.tasksRepo ?? undefined, eventBus: deps.eventBus,
  };
  const editedFiles = new Set<string>();

  for (let step = 0; step < 8; step++) {
    let text = '';
    const calls: NormalizedToolCall[] = [];
    for await (const chunk of adapter.chatStream({ modelId, role: 'coder', messages, tools, maxOutputTokens: (deps.defaultMaxOutputTokens && deps.defaultMaxOutputTokens > 0) ? deps.defaultMaxOutputTokens : 16384 }, resolved.apiKeyId)) {
      if (chunk.type === 'text' && chunk.text) text += chunk.text;
      else if (chunk.type === 'tool_call' && chunk.toolCall) calls.push(chunk.toolCall);
      else if (chunk.type === 'usage' && chunk.usage) {
        const { deltaTokens, deltaUsd } = computeUsageDelta(chunk.usage, adapter.provider, modelId, resolved.isFreeTier);
        deps.swarmRepo.addSpend(session.id, deltaUsd, deltaTokens);
      }
    }
    if (calls.length === 0) break;
    messages.push({ role: 'assistant', content: text, toolCalls: calls });
    for (const tc of calls) {
      const callId = tc.id ?? (tc as { callId?: string }).callId ?? tc.name;
      if (deps.executeTool) {
        const res = await deps.executeTool(toolCtx, tc);
        if (res.editedFile) editedFiles.add(res.editedFile);
        messages.push({ role: 'tool', toolCallId: callId, toolName: tc.name, content: res.output });
      }
    }
  }

  for (const rel of editedFiles) {
    const src = path.join(deps.workspaceDir, rel);
    if (!existsSync(src)) continue;
    const content = await fs.readFile(src, 'utf8');
    for (const wt of preserved) {
      if (!existsSync(wt.worktreePath)) continue;
      const dst = path.join(wt.worktreePath, rel);
      await fs.mkdir(path.dirname(dst), { recursive: true });
      await fs.writeFile(dst, content, 'utf8');
    }
  }
}

export async function resolveSwarmConflict(params: {
  swarmId: string; input: ResolveConflictInput; deps: SwarmOrchestratorDeps;
  workerWorktrees: Map<string, SwarmWorkerWorktree>; preservedWorktrees: Map<string, SwarmWorkerWorktree[]>;
  defaultProvider?: ProviderId; defaultModelId?: string; defaultApiKeyId?: string | null;
}): Promise<SwarmSnapshot> {
  const { swarmId, input, deps, workerWorktrees, preservedWorktrees } = params;
  const wsMeta = deps.workspaceId ? { workspaceId: deps.workspaceId } : {};
  const session = deps.swarmRepo.getSession(swarmId);
  if (!session) throw new Error(`Swarm session "${swarmId}" not found`);

  const preserved = collectSwarmWorktrees({ swarmId, workspaceDir: deps.workspaceDir, swarmRepo: deps.swarmRepo, workerWorktrees, preservedWorktrees });

  if (input.strategy === 'manual') {
    if (deps.worktreeCoordinator && preserved.length > 0) {
      await deps.worktreeCoordinator.cleanupWorktrees({
        workspaceDir: deps.workspaceDir, workers: preserved, stopScopedProcesses: deps.stopScopedProcesses,
      });
    }
    for (const wt of preserved) workerWorktrees.delete(wt.workerId);
    preservedWorktrees.delete(swarmId);
    deps.swarmRepo.updateSession(swarmId, { status: 'COMPLETED', completedAt: new Date().toISOString() });
    deps.eventBus.publish({ topic: 'swarm.updated', source: 'swarm-orchestrator', ...wsMeta, payload: { swarmId, status: 'COMPLETED' } });
    deps.eventBus.publish({ topic: 'swarm.completed', source: 'swarm-orchestrator', ...wsMeta, payload: { swarmId, strategy: 'manual' } });
    return { session: deps.swarmRepo.getSession(swarmId)!, workers: deps.swarmRepo.listWorkers(swarmId) };
  }

  const parsed = session.mergeReportJson ? (JSON.parse(session.mergeReportJson) as { conflicts?: Array<{ filePath: string }> }) : {};
  const conflictFiles = (parsed.conflicts ?? []).map((c) => c.filePath);
  await runAgentConflictPass({
    session, conflictFiles, instructions: input.instructions, preserved, deps,
    defaultProvider: params.defaultProvider, defaultModelId: params.defaultModelId, defaultApiKeyId: params.defaultApiKeyId,
  });

  if (deps.worktreeCoordinator && preserved.length > 0) {
    const res = await reconcileSwarmOnCompletion({
      swarmId, projectId: deps.projectId, workspaceDir: deps.workspaceDir, workspaceId: deps.workspaceId,
      contractLockJson: session.contractLockJson, workers: preserved,
      coordinator: deps.worktreeCoordinator, swarmRepo: deps.swarmRepo, eventBus: deps.eventBus, provRepo: deps.provRepo,
      stopScopedProcesses: deps.stopScopedProcesses,
    });
    if (res.status === 'MERGED') {
      for (const wt of preserved) workerWorktrees.delete(wt.workerId);
      preservedWorktrees.delete(swarmId);
    } else {
      preservedWorktrees.set(swarmId, res.preservedWorktrees);
    }
  } else {
    deps.swarmRepo.updateSession(swarmId, { status: 'COMPLETED', completedAt: new Date().toISOString() });
    deps.eventBus.publish({ topic: 'swarm.updated', source: 'swarm-orchestrator', ...wsMeta, payload: { swarmId, status: 'COMPLETED' } });
    deps.eventBus.publish({ topic: 'swarm.completed', source: 'swarm-orchestrator', ...wsMeta, payload: { swarmId, strategy: 'agent' } });
  }
  return { session: deps.swarmRepo.getSession(swarmId)!, workers: deps.swarmRepo.listWorkers(swarmId) };
}
