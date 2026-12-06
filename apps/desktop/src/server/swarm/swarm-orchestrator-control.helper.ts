/**
 * @fileoverview Worktree cleanup and worker revert helpers for SwarmOrchestrator.
 */
import type { SwarmRepository } from '../../../../../packages/storage/src/index.ts';
import { rollbackCheckpointArtifacts } from '../turns/turn-revert-service.ts';
import type { SwarmAdmissionGuard } from './swarm-admission.helper.ts';
import type { SwarmOrchestratorDeps } from './swarm-types.ts';
import type { SwarmWorkerRunner } from './swarm-worker-runner.ts';
import type { SwarmWorkerWorktree } from './swarm-worktree-coordinator.ts';

/** Collects worktree handles for a swarm from in-memory maps with DB fallback. */
export function collectSwarmWorktrees(params: {
  swarmId: string; workspaceDir: string; swarmRepo: SwarmRepository;
  workerWorktrees: Map<string, SwarmWorkerWorktree>; preservedWorktrees: Map<string, SwarmWorkerWorktree[]>;
}): SwarmWorkerWorktree[] {
  const byWorker = new Map<string, SwarmWorkerWorktree>();
  for (const wt of params.preservedWorktrees.get(params.swarmId) ?? []) byWorker.set(wt.workerId, wt);
  for (const worker of params.swarmRepo.listWorkers(params.swarmId)) {
    const mem = params.workerWorktrees.get(worker.id);
    if (mem) {
      byWorker.set(worker.id, mem);
    } else if (worker.worktreePath && worker.vcsBranch && !byWorker.has(worker.id)) {
      byWorker.set(worker.id, {
        workerId: worker.id, workerName: worker.name, rootWorkspaceDir: params.workspaceDir,
        worktreePath: worker.worktreePath, branch: worker.vcsBranch,
        baseRevisionId: worker.baseRevisionId ?? undefined, memoryWorkspaceDir: params.workspaceDir,
      });
    }
  }
  return Array.from(byWorker.values());
}

/** Cleans up all provisioned worktrees for a swarm and clears in-memory tracking maps. */
export async function cleanupSwarmWorktreesHelper(params: {
  swarmId: string; deps: SwarmOrchestratorDeps;
  workerWorktrees: Map<string, SwarmWorkerWorktree>; preservedWorktrees: Map<string, SwarmWorkerWorktree[]>;
}): Promise<void> {
  const worktrees = collectSwarmWorktrees({
    swarmId: params.swarmId, workspaceDir: params.deps.workspaceDir, swarmRepo: params.deps.swarmRepo,
    workerWorktrees: params.workerWorktrees, preservedWorktrees: params.preservedWorktrees,
  });
  if (params.deps.worktreeCoordinator && worktrees.length > 0) {
    await params.deps.worktreeCoordinator.cleanupWorktrees({
      workspaceDir: params.deps.workspaceDir, workers: worktrees, stopScopedProcesses: params.deps.stopScopedProcesses,
    });
  }
  for (const wt of worktrees) params.workerWorktrees.delete(wt.workerId);
  params.preservedWorktrees.delete(params.swarmId);
}

/** Reverts a worker's file snapshots/worktree edits and marks provenance spans as `REVERTED`. */
export async function revertWorkerHelper(params: {
  swarmId: string; workerId: string; deps: SwarmOrchestratorDeps;
  workerWorktrees: Map<string, SwarmWorkerWorktree>;
  cancelWorker: (swarmId: string, workerId: string) => Promise<{ ok: boolean }>;
}): Promise<{ ok: boolean; restoredFiles: string[] }> {
  const { swarmId, workerId, deps, workerWorktrees } = params;
  const worker = deps.swarmRepo.getWorker(workerId);
  if (!worker || worker.swarmId !== swarmId) return { ok: false, restoredFiles: [] };
  if (!['COMPLETED', 'FAILED', 'ABORTED'].includes(worker.status)) await params.cancelWorker(swarmId, workerId);

  const restoredFiles: string[] = [];
  rollbackCheckpointArtifacts(deps.workspaceDir, `swarm-${workerId}`, restoredFiles);
  rollbackCheckpointArtifacts(deps.workspaceDir, workerId, restoredFiles);

  const wt: SwarmWorkerWorktree | null = workerWorktrees.get(workerId) ?? (worker.worktreePath && worker.vcsBranch
    ? {
      workerId: worker.id, workerName: worker.name, rootWorkspaceDir: deps.workspaceDir,
      worktreePath: worker.worktreePath, branch: worker.vcsBranch,
      baseRevisionId: worker.baseRevisionId ?? undefined, memoryWorkspaceDir: deps.workspaceDir,
    }
    : null);
  if (wt && deps.worktreeCoordinator) {
    await deps.worktreeCoordinator.cleanupWorktrees({
      workspaceDir: deps.workspaceDir, workers: [wt], stopScopedProcesses: deps.stopScopedProcesses,
    });
    workerWorktrees.delete(workerId);
  }

  if (deps.provRepo) {
    for (const span of deps.provRepo.listProjectSpans(deps.projectId)) {
      if ((span.conversationNodeId === workerId || span.turnId === workerId || span.turnId === `swarm-${workerId}`) && span.status !== 'REVERTED') {
        deps.provRepo.updateSpanStatus(span.id, 'REVERTED');
      }
    }
  }

  const uniqueRestored = Array.from(new Set([...restoredFiles, ...(worker.editedFiles ?? [])]));
  deps.eventBus.publish({
    topic: 'swarm.updated', source: 'swarm-orchestrator',
    ...(deps.workspaceId ? { workspaceId: deps.workspaceId } : {}),
    payload: { swarmId, workerId, reverted: true, restoredFiles: uniqueRestored },
  });
  return { ok: true, restoredFiles: uniqueRestored };
}

async function awaitWorkerLoops(loops: Promise<void>[], timeoutMs = 2500): Promise<void> {
  if (loops.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(loops),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); timer.unref?.(); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Enforces session USD/token budget, aborting active workers and cleaning up worktrees on breach. */
export function checkSwarmBudgetHelper(params: {
  swarmId: string; deps: SwarmOrchestratorDeps; guard: SwarmAdmissionGuard;
  runners: Map<string, SwarmWorkerRunner>; mailboxUnsubs: Map<string, () => void>;
  workerWorktrees: Map<string, SwarmWorkerWorktree>; preservedWorktrees: Map<string, SwarmWorkerWorktree[]>;
  workerLoops?: Map<string, Promise<void>>;
}): void {
  const { swarmId, deps, guard, runners, mailboxUnsubs, workerWorktrees, preservedWorktrees, workerLoops } = params;
  const session = deps.swarmRepo.getSession(swarmId);
  if (!session || ['COMPLETED', 'FAILED', 'ABORTED'].includes(session.status)) return;
  const check = guard.checkBudget(session);
  if (check.ok) return;

  const loops: Promise<void>[] = [];
  for (const w of deps.swarmRepo.listWorkers(swarmId)) {
    const loop = workerLoops?.get(w.id);
    if (loop) loops.push(loop);
    mailboxUnsubs.get(w.id)?.();
    mailboxUnsubs.delete(w.id);
    if (!['COMPLETED', 'FAILED', 'ABORTED'].includes(w.status)) {
      runners.get(w.id)?.cancel(check.reason);
      deps.swarmRepo.updateWorker(w.id, { status: 'ABORTED', error: check.reason, completedAt: new Date().toISOString() });
    }
  }
  deps.swarmRepo.updateSession(swarmId, { status: 'ABORTED', completedAt: new Date().toISOString() });
  deps.eventBus.publish({
    topic: 'swarm.updated', source: 'swarm-orchestrator',
    ...(deps.workspaceId ? { workspaceId: deps.workspaceId } : {}),
    payload: { swarmId, status: 'ABORTED', reason: check.reason },
  });
  void awaitWorkerLoops(loops).then(() => cleanupSwarmWorktreesHelper({ swarmId, deps, workerWorktrees, preservedWorktrees }));
}

/** Cancels all workers, updates session to ABORTED, cleans up worktrees, and emits `swarm.updated`. */
export async function cancelSwarmHelper(params: {
  swarmId: string; deps: SwarmOrchestratorDeps;
  runners: Map<string, SwarmWorkerRunner>; mailboxUnsubs: Map<string, () => void>;
  workerWorktrees: Map<string, SwarmWorkerWorktree>; preservedWorktrees: Map<string, SwarmWorkerWorktree[]>;
  workerLoops?: Map<string, Promise<void>>;
}): Promise<{ ok: boolean }> {
  const { swarmId, deps, runners, mailboxUnsubs, workerWorktrees, preservedWorktrees, workerLoops } = params;
  const loops: Promise<void>[] = [];
  for (const w of deps.swarmRepo.listWorkers(swarmId)) {
    const loop = workerLoops?.get(w.id);
    if (loop) loops.push(loop);
    mailboxUnsubs.get(w.id)?.();
    mailboxUnsubs.delete(w.id);
    runners.get(w.id)?.cancel('Swarm cancelled');
    runners.delete(w.id);
    if (!['COMPLETED', 'FAILED', 'ABORTED'].includes(w.status)) {
      deps.swarmRepo.updateWorker(w.id, { status: 'ABORTED', completedAt: new Date().toISOString() });
    }
  }
  deps.swarmRepo.updateSession(swarmId, { status: 'ABORTED', completedAt: new Date().toISOString() });
  await awaitWorkerLoops(loops);
  await cleanupSwarmWorktreesHelper({ swarmId, deps, workerWorktrees, preservedWorktrees });
  deps.eventBus.publish({
    topic: 'swarm.updated', source: 'swarm-orchestrator',
    ...(deps.workspaceId ? { workspaceId: deps.workspaceId } : {}),
    payload: { swarmId, status: 'ABORTED' },
  });
  return { ok: true };
}
