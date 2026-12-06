/**
 * @fileoverview Worktree reconciliation and manual/agent conflict resolution helpers.
 */
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import type { ChatMessage, NormalizedToolCall } from '../../../../../packages/shared-types/src/index.ts';
import type { ProvenanceRepository, SwarmRepository, SwarmSessionRecord } from '../../../../../packages/storage/src/index.ts';
import type { DaemonEventBus } from '../daemon/daemon-event-bus.ts';
import type { ToolExecContext } from '../turns/agent-tools-executor.ts';
import { collectSwarmWorktrees } from './swarm-orchestrator-control.helper.ts';
import type { ResolveConflictInput, SwarmOrchestratorDeps, SwarmSnapshot } from './swarm-types.ts';
import { computeUsageDelta, SWARM_WORKER_TOOLS } from './swarm-worker-runner.helper.ts';
import type { SwarmReconcileResult, SwarmWorkerWorktree, SwarmWorktreeCoordinator } from './swarm-worktree-coordinator.ts';

export async function reconcileSwarmOnCompletion(params: {
  swarmId: string; projectId: string; workspaceDir: string; contractLockJson: string | null;
  workers: SwarmWorkerWorktree[]; coordinator: SwarmWorktreeCoordinator;
  swarmRepo: SwarmRepository; eventBus: DaemonEventBus; provRepo?: ProvenanceRepository;
}): Promise<SwarmReconcileResult> {
  const contractLockFiles = params.contractLockJson ? (JSON.parse(params.contractLockJson) as string[]) : [];
  const result = await params.coordinator.reconcileAndApply({
    workspaceDir: params.workspaceDir, projectId: params.projectId, swarmId: params.swarmId,
    workers: params.workers, contractLockFiles, provRepo: params.provRepo,
  });

  if (result.status === 'CONFLICT') {
    params.swarmRepo.updateSession(params.swarmId, { status: 'CONFLICT', mergeReportJson: JSON.stringify(result.report) });
    params.eventBus.publish({ topic: 'swarm.updated', source: 'swarm-orchestrator', payload: { swarmId: params.swarmId, status: 'CONFLICT' } });
    params.eventBus.publish({ topic: 'swarm.conflict', source: 'swarm-orchestrator', payload: { swarmId: params.swarmId, conflicts: result.conflictFiles } });
  } else {
    params.swarmRepo.updateSession(params.swarmId, { status: 'COMPLETED', mergeReportJson: JSON.stringify(result.report), completedAt: new Date().toISOString() });
    params.eventBus.publish({ topic: 'swarm.updated', source: 'swarm-orchestrator', payload: { swarmId: params.swarmId, status: 'COMPLETED' } });
    params.eventBus.publish({ topic: 'swarm.completed', source: 'swarm-orchestrator', payload: { swarmId: params.swarmId, appliedFiles: result.appliedFiles } });
  }
  return result;
}

async function runAgentConflictPass(params: {
  session: SwarmSessionRecord; conflictFiles: string[]; instructions?: string;
  preserved: SwarmWorkerWorktree[]; deps: SwarmOrchestratorDeps;
}): Promise<void> {
  const { session, conflictFiles, instructions, preserved, deps } = params;
  if (!deps.resolveAdapter) return;
  const resolved = await deps.resolveAdapter('anthropic');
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
    mode: 'project', workspaceDir: deps.workspaceDir, memoryWorkspaceDir: deps.workspaceDir,
    projectId: deps.projectId, nodeId: session.id, checkpointId: `swarm-resolve-${session.id}`,
    provRepo: deps.provRepo, tasksRepo: deps.tasksRepo ?? undefined, eventBus: deps.eventBus,
  };
  const editedFiles = new Set<string>();

  for (let step = 0; step < 8; step++) {
    let text = '';
    const calls: NormalizedToolCall[] = [];
    for await (const chunk of adapter.chatStream({ modelId: 'claude-sonnet-4', role: 'coder', messages, tools }, resolved.apiKeyId)) {
      if (chunk.type === 'text' && chunk.text) text += chunk.text;
      else if (chunk.type === 'tool_call' && chunk.toolCall) calls.push(chunk.toolCall);
      else if (chunk.type === 'usage' && chunk.usage) {
        const { deltaTokens, deltaUsd } = computeUsageDelta(chunk.usage, adapter.provider, 'claude-sonnet-4', resolved.isFreeTier);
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
}): Promise<SwarmSnapshot> {
  const { swarmId, input, deps, workerWorktrees, preservedWorktrees } = params;
  const session = deps.swarmRepo.getSession(swarmId);
  if (!session) throw new Error(`Swarm session "${swarmId}" not found`);

  const preserved = collectSwarmWorktrees({ swarmId, workspaceDir: deps.workspaceDir, swarmRepo: deps.swarmRepo, workerWorktrees, preservedWorktrees });

  if (input.strategy === 'manual') {
    if (deps.worktreeCoordinator && preserved.length > 0) {
      await deps.worktreeCoordinator.cleanupWorktrees({ workspaceDir: deps.workspaceDir, workers: preserved });
    }
    for (const wt of preserved) workerWorktrees.delete(wt.workerId);
    preservedWorktrees.delete(swarmId);
    deps.swarmRepo.updateSession(swarmId, { status: 'COMPLETED', completedAt: new Date().toISOString() });
    deps.eventBus.publish({ topic: 'swarm.updated', source: 'swarm-orchestrator', payload: { swarmId, status: 'COMPLETED' } });
    deps.eventBus.publish({ topic: 'swarm.completed', source: 'swarm-orchestrator', payload: { swarmId, strategy: 'manual' } });
    return { session: deps.swarmRepo.getSession(swarmId)!, workers: deps.swarmRepo.listWorkers(swarmId) };
  }

  const parsed = session.mergeReportJson ? (JSON.parse(session.mergeReportJson) as { conflicts?: Array<{ filePath: string }> }) : {};
  const conflictFiles = (parsed.conflicts ?? []).map((c) => c.filePath);
  await runAgentConflictPass({ session, conflictFiles, instructions: input.instructions, preserved, deps });

  if (deps.worktreeCoordinator && preserved.length > 0) {
    const res = await reconcileSwarmOnCompletion({
      swarmId, projectId: deps.projectId, workspaceDir: deps.workspaceDir,
      contractLockJson: session.contractLockJson, workers: preserved,
      coordinator: deps.worktreeCoordinator, swarmRepo: deps.swarmRepo, eventBus: deps.eventBus, provRepo: deps.provRepo,
    });
    if (res.status === 'MERGED') {
      for (const wt of preserved) workerWorktrees.delete(wt.workerId);
      preservedWorktrees.delete(swarmId);
    } else {
      preservedWorktrees.set(swarmId, res.preservedWorktrees);
    }
  } else {
    deps.swarmRepo.updateSession(swarmId, { status: 'COMPLETED', completedAt: new Date().toISOString() });
    deps.eventBus.publish({ topic: 'swarm.updated', source: 'swarm-orchestrator', payload: { swarmId, status: 'COMPLETED' } });
    deps.eventBus.publish({ topic: 'swarm.completed', source: 'swarm-orchestrator', payload: { swarmId, strategy: 'agent' } });
  }
  return { session: deps.swarmRepo.getSession(swarmId)!, workers: deps.swarmRepo.listWorkers(swarmId) };
}
