/**
 * @fileoverview Dispatch and completion helpers for SwarmOrchestrator.
 */
import type { ProviderId } from '../../../../../packages/shared-types/src/index.ts';
import type { SwarmSessionRecord, SwarmWorkerRecord, WorkspaceTasksRepository } from '../../../../../packages/storage/src/index.ts';
import type { SwarmAdmissionGuard } from './swarm-admission.helper.ts';
import type { SwarmIpcEnvelope } from './swarm-ipc-mailbox.ts';
import { cleanupSwarmWorktreesHelper } from './swarm-orchestrator-control.helper.ts';
import type { SpawnWorkerInput, SwarmOrchestratorDeps, SwarmWorkerRunParams } from './swarm-types.ts';
import { SwarmWorkerRunner } from './swarm-worker-runner.ts';
import type { SwarmWorkerWorktree } from './swarm-worktree-coordinator.ts';
import { reconcileSwarmOnCompletion } from './swarm-worktree-reconcile.helper.ts';

function collectTransitiveBlockerTaskIds(tasksRepo: WorkspaceTasksRepository, taskId: string): Set<string> {
  const visited = new Set<string>();
  const queue: string[] = [taskId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const task = tasksRepo.getTaskById(cur);
    for (const bid of task?.blockedBy ?? []) {
      if (!bid || visited.has(bid)) continue;
      visited.add(bid);
      queue.push(bid);
    }
  }
  return visited;
}

export async function dispatchWorkerHelper(params: {
  session: SwarmSessionRecord;
  worker: SwarmWorkerRecord;
  spawnInput?: SpawnWorkerInput;
  deps: SwarmOrchestratorDeps;
  guard: SwarmAdmissionGuard;
  runners: Map<string, SwarmWorkerRunner>;
  mailboxUnsubs: Map<string, () => void>;
  workerWorktrees: Map<string, SwarmWorkerWorktree>;
  workerLoops?: Map<string, Promise<void>>;
  defaultProvider?: ProviderId;
  defaultModelId?: string;
  defaultApiKeyId?: string | null;
  checkSwarmBudget: (swarmId: string) => void;
  handleWorkerTerminal: (swarmId: string) => Promise<void>;
}): Promise<void> {
  const { session, worker, spawnInput, deps, guard, runners, mailboxUnsubs, workerWorktrees } = params;
  const wsMeta = deps.workspaceId ? { workspaceId: deps.workspaceId } : {};
  let worktreePath: string | null = null;
  let currentWorker = worker;

  if (worker.isolationMode === 'worktree' && deps.worktreeCoordinator) {
    try {
      const wt = await deps.worktreeCoordinator.provisionWorkerWorktree({
        workspaceDir: deps.workspaceDir, swarmId: session.id, workerId: worker.id, workerName: worker.name,
      });
      workerWorktrees.set(worker.id, wt);
      worktreePath = wt.worktreePath;
      currentWorker = deps.swarmRepo.updateWorker(worker.id, {
        worktreePath: wt.worktreePath,
        vcsBranch: wt.branch,
        baseRevisionId: wt.baseRevisionId ?? null,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      deps.swarmRepo.updateWorker(worker.id, { status: 'FAILED', error: msg, completedAt: new Date().toISOString() });
      deps.eventBus.publish({ topic: 'swarm.updated', source: 'swarm-orchestrator', ...wsMeta, payload: { swarmId: session.id, workerId: worker.id, status: 'FAILED' } });
      await params.handleWorkerTerminal(session.id);
      return;
    }
  }

  const controller = new AbortController();
  const runner = new SwarmWorkerRunner(controller);
  runners.set(worker.id, runner);

  if (deps.mailbox) {
    const keys = Array.from(new Set([worker.id, worker.name, worker.name.startsWith('@') ? worker.name : `@${worker.name}`]));
    const seenIds = new Set<string>();
    for (const k of keys) {
      for (const env of deps.mailbox.drainInbox(k)) {
        if (!seenIds.has(env.id)) { seenIds.add(env.id); runner.receiveIpc(env); }
      }
    }
    const wakeOnMsg = (env: SwarmIpcEnvelope) => {
      runner.receiveIpc(env);
      if (runner.status === 'WAITING') runner.wake('ipc_message');
    };
    const unsubs = keys.map((k) => deps.mailbox!.registerRecipient(k, wakeOnMsg));
    mailboxUnsubs.set(worker.id, () => { for (const unsub of unsubs) unsub(); });
  }

  const cleanupListener = () => {
    mailboxUnsubs.get(worker.id)?.();
    mailboxUnsubs.delete(worker.id);
    runners.delete(worker.id);
  };

  const runParams: SwarmWorkerRunParams = {
    session,
    worker: currentWorker,
    systemPrompt: spawnInput?.systemPrompt,
    taskPrompt: spawnInput?.taskPrompt,
    modelId: spawnInput?.modelId ?? params.defaultModelId ?? deps.defaultModelId ?? 'gemini-2.5-flash',
    provider: spawnInput?.provider ?? params.defaultProvider ?? deps.defaultProvider ?? 'gemini',
    apiKeyId: spawnInput?.apiKeyId ?? params.defaultApiKeyId ?? deps.defaultApiKeyId ?? null,
    maxOutputTokens: (deps.defaultMaxOutputTokens && deps.defaultMaxOutputTokens > 0) ? deps.defaultMaxOutputTokens : 16384,
    syncUpstreamFiles: (worker.isolationMode === 'worktree' && deps.worktreeCoordinator && worker.taskId && deps.tasksRepo)
      ? async () => {
        const targetWt = workerWorktrees.get(worker.id);
        if (!targetWt || !deps.worktreeCoordinator || !deps.tasksRepo || !worker.taskId) return [];
        const blockerIds = collectTransitiveBlockerTaskIds(deps.tasksRepo, worker.taskId);
        if (blockerIds.size === 0) return [];
        const upWts = deps.swarmRepo.listWorkers(session.id)
          .filter((w) => w.id !== worker.id && w.status === 'COMPLETED' && w.taskId && blockerIds.has(w.taskId))
          .map((w) => workerWorktrees.get(w.id))
          .filter((wt): wt is SwarmWorkerWorktree => Boolean(wt));
        return upWts.length > 0 ? deps.worktreeCoordinator.syncUpstreamFiles(targetWt, upWts) : [];
      }
      : undefined,
    workspaceDir: deps.workspaceDir,
    worktreePath,
    workspaceId: deps.workspaceId,
    swarmRepo: deps.swarmRepo,
    tasksRepo: deps.tasksRepo,
    provRepo: deps.provRepo,
    artifactStore: deps.artifactStore,
    mailbox: deps.mailbox,
    fileLeaseGuard: deps.fileLeaseGuard,
    eventBus: deps.eventBus,
    admissionGuard: guard,
    tools: deps.tools,
    resolveAdapter: deps.resolveAdapter,
    executeTool: deps.executeTool,
    signal: controller.signal,
    onStatusChange: (status) => {
      deps.eventBus.publish({ topic: 'swarm.updated', source: 'swarm-orchestrator', ...wsMeta, payload: { swarmId: session.id, workerId: worker.id, status } });
    },
    onSpend: () => params.checkSwarmBudget(session.id),
    onComplete: () => {
      cleanupListener();
      void params.handleWorkerTerminal(session.id);
    },
  };
  const loop = runner.runWorkerLoop(runParams).catch(() => {
    cleanupListener();
    void params.handleWorkerTerminal(session.id);
  }).finally(() => {
    params.workerLoops?.delete(worker.id);
  });
  params.workerLoops?.set(worker.id, loop);
}

export function abortDeadlockedDependents(params: {
  swarmId: string;
  deps: SwarmOrchestratorDeps;
  runners: Map<string, SwarmWorkerRunner>;
}): number {
  const { swarmId, deps, runners } = params;
  if (!deps.tasksRepo) return 0;
  const workers = deps.swarmRepo.listWorkers(swarmId);
  if (workers.some((w) => ['RUNNING', 'QUEUED', 'PAUSED'].includes(w.status))) return 0;
  const waiting = workers.filter((w) => w.status === 'WAITING');
  if (waiting.length === 0) return 0;
  const failedTaskIds = new Set(
    workers
      .filter((w) => (w.status === 'FAILED' || w.status === 'ABORTED') && w.taskId)
      .map((w) => w.taskId!)
      .filter((tid) => deps.tasksRepo!.getTaskById(tid)?.status === 'blocked'),
  );
  if (failedTaskIds.size === 0) return 0;
  const allDeadlocked = waiting.every((w) => {
    if (!w.taskId) return false;
    const blockers = collectTransitiveBlockerTaskIds(deps.tasksRepo!, w.taskId);
    return [...blockers].some((bid) => failedTaskIds.has(bid));
  });
  if (!allDeadlocked) return 0;
  let aborted = 0;
  for (const w of waiting) {
    const runner = runners.get(w.id);
    if (runner) { runner.cancel('Blocked by failed upstream worker'); aborted += 1; }
  }
  return aborted;
}

export async function finishSwarmIfComplete(params: {
  swarmId: string;
  deps: SwarmOrchestratorDeps;
  workerWorktrees: Map<string, SwarmWorkerWorktree>;
  preservedWorktrees: Map<string, SwarmWorkerWorktree[]>;
}): Promise<void> {
  const { swarmId, deps, workerWorktrees, preservedWorktrees } = params;
  const wsMeta = deps.workspaceId ? { workspaceId: deps.workspaceId } : {};
  const workers = deps.swarmRepo.listWorkers(swarmId);
  if (!workers.every((w) => ['COMPLETED', 'FAILED', 'ABORTED'].includes(w.status))) return;

  const session = deps.swarmRepo.getSession(swarmId);
  if (!session || ['COMPLETED', 'FAILED', 'ABORTED', 'CONFLICT'].includes(session.status)) return;

  const anyCompleted = workers.some((w) => w.status === 'COMPLETED');
  if (session.isolationMode === 'worktree' && deps.worktreeCoordinator && anyCompleted) {
    const wts = workers.map((w) => workerWorktrees.get(w.id)).filter(Boolean) as SwarmWorkerWorktree[];
    const res = await reconcileSwarmOnCompletion({
      swarmId, projectId: deps.projectId, workspaceDir: deps.workspaceDir, workspaceId: deps.workspaceId,
      contractLockJson: session.contractLockJson, workers: wts, coordinator: deps.worktreeCoordinator,
      swarmRepo: deps.swarmRepo, eventBus: deps.eventBus, provRepo: deps.provRepo,
      stopScopedProcesses: deps.stopScopedProcesses,
    });
    if (res.status === 'CONFLICT') preservedWorktrees.set(swarmId, res.preservedWorktrees);
    else {
      for (const wt of wts) workerWorktrees.delete(wt.workerId);
    }
  } else {
    if (session.isolationMode === 'worktree' && deps.worktreeCoordinator) {
      await cleanupSwarmWorktreesHelper({ swarmId, deps, workerWorktrees, preservedWorktrees });
    }
    const anyFailed = workers.some((w) => w.status === 'FAILED');
    const allAborted = workers.every((w) => w.status === 'ABORTED');
    const status = allAborted ? 'ABORTED' : anyFailed ? 'FAILED' : 'COMPLETED';
    deps.swarmRepo.updateSession(swarmId, { status, completedAt: new Date().toISOString() });
    deps.eventBus.publish({ topic: 'swarm.updated', source: 'swarm-orchestrator', ...wsMeta, payload: { swarmId, status } });
    if (status === 'COMPLETED') {
      deps.eventBus.publish({ topic: 'swarm.completed', source: 'swarm-orchestrator', ...wsMeta, payload: { swarmId, appliedFiles: [] } });
    }
  }
}
