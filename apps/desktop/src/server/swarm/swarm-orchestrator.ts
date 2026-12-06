/**
 * @fileoverview Swarm Orchestrator managing worker dispatch, reactive wakeup,
 * task dependencies, budget controls, worktree lifecycle, and conflict resolution.
 */
import type { HardwareSnapshot } from '../../../../../packages/shared-types/src/index.ts';
import { SwarmAdmissionGuard } from './swarm-admission.helper.ts';
import { cancelSwarmHelper, checkSwarmBudgetHelper, revertWorkerHelper } from './swarm-orchestrator-control.helper.ts';
import { dispatchWorkerHelper, finishSwarmIfComplete } from './swarm-orchestrator-dispatch.helper.ts';
import type {
  ResolveConflictInput, SpawnSwarmInput, SpawnWorkerInput, SwarmOrchestratorDeps, SwarmSnapshot,
} from './swarm-types.ts';
import type { SwarmWorkerRunner } from './swarm-worker-runner.ts';
import type { SwarmWorkerWorktree } from './swarm-worktree-coordinator.ts';
import { resolveSwarmConflict } from './swarm-worktree-reconcile.helper.ts';

export class SwarmOrchestrator {
  private readonly deps: SwarmOrchestratorDeps;
  private readonly guard: SwarmAdmissionGuard;
  private readonly runners = new Map<string, SwarmWorkerRunner>();
  private readonly workerInputs = new Map<string, SpawnWorkerInput>();
  private readonly mailboxUnsubs = new Map<string, () => void>();
  private readonly workerWorktrees = new Map<string, SwarmWorkerWorktree>();
  private readonly preservedWorktrees = new Map<string, SwarmWorkerWorktree[]>();
  private readonly dispatchingWorkers = new Set<string>();
  private readonly finishingSwarms = new Map<string, Promise<void>>();
  private readonly unsubTask: () => void;

  constructor(deps: SwarmOrchestratorDeps) {
    this.deps = deps;
    this.guard = deps.admissionGuard ?? new SwarmAdmissionGuard();
    this.unsubTask = deps.eventBus.subscribe(['task.updated'], (evt) => {
      this.handleTaskUpdated(evt.payload?.taskId as string | undefined);
    });
  }

  async spawnSwarm(input: SpawnSwarmInput): Promise<SwarmSnapshot> {
    const session = this.deps.swarmRepo.createSession({
      id: input.id, projectId: input.projectId, parentNodeId: input.parentNodeId,
      title: input.title, description: input.description, isolationMode: input.isolationMode ?? 'shared',
      budgetUsd: input.budgetUsd, budgetTokens: input.budgetTokens, maxConcurrentWorkers: input.maxConcurrentWorkers ?? 4,
      contractLockJson: input.contractLockFiles ? JSON.stringify(input.contractLockFiles) : null,
    });
    for (const w of input.workers) {
      const created = this.deps.swarmRepo.createWorker({
        id: w.id, swarmId: session.id, name: w.name, role: w.role, status: 'QUEUED',
        isolationMode: w.isolationMode ?? session.isolationMode, taskId: w.taskId ?? null,
      });
      this.workerInputs.set(created.id, w);
    }
    this.deps.eventBus.publish({ topic: 'swarm.updated', source: 'swarm-orchestrator', payload: { swarmId: session.id, status: session.status } });
    await this.dispatchPendingWorkers(session.id, input.hardwareSnapshot);
    return this.getSwarm(session.id)!;
  }

  async dispatchPendingWorkers(swarmId: string, snapshot?: HardwareSnapshot): Promise<void> {
    const session = this.deps.swarmRepo.getSession(swarmId);
    if (!session || ['COMPLETED', 'FAILED', 'ABORTED', 'CONFLICT'].includes(session.status)) return;
    const workers = this.deps.swarmRepo.listWorkers(swarmId);
    let active = workers.filter((w) => ['RUNNING', 'WAITING', 'PAUSED'].includes(w.status)).length;

    for (const worker of workers.filter((w) => w.status === 'QUEUED')) {
      if (this.runners.has(worker.id) || this.dispatchingWorkers.has(worker.id)) continue;
      const spawnInput = this.workerInputs.get(worker.id);
      const allowed = this.guard.canDispatchWorker({
        activeWorkers: active, maxConcurrentWorkers: session.maxConcurrentWorkers,
        isLocalModel: Boolean(spawnInput?.isLocalModel), modelId: spawnInput?.modelId ?? worker.name, hardwareSnapshot: snapshot,
      });
      if (!allowed.allowed) break;
      active++;
      this.dispatchingWorkers.add(worker.id);
      try {
        await dispatchWorkerHelper({
          session, worker, spawnInput, deps: this.deps, guard: this.guard,
          runners: this.runners, mailboxUnsubs: this.mailboxUnsubs, workerWorktrees: this.workerWorktrees,
          checkSwarmBudget: (id) => this.checkSwarmBudget(id),
          handleWorkerTerminal: (id) => this.handleWorkerTerminal(id),
        });
      } finally { this.dispatchingWorkers.delete(worker.id); }
    }
  }

  async sendHumanMessage(swarmId: string, workerNameOrId: string, text: string): Promise<{ ok: boolean; wokeWorker: boolean }> {
    const worker = this.deps.swarmRepo.listWorkers(swarmId).find((w) => w.id === workerNameOrId || w.name === workerNameOrId);
    if (!worker) return { ok: false, wokeWorker: false };
    const runner = this.runners.get(worker.id);
    if (!runner) return { ok: false, wokeWorker: false };
    runner.receiveHumanMessage(text);
    const wasWaiting = runner.status === 'WAITING';
    if (wasWaiting) runner.wake('human_message');
    return { ok: true, wokeWorker: wasWaiting };
  }

  pauseWorker(swarmId: string, workerId: string): { ok: boolean } {
    const worker = this.deps.swarmRepo.getWorker(workerId);
    if (!worker || worker.swarmId !== swarmId || ['COMPLETED', 'FAILED', 'ABORTED'].includes(worker.status)) return { ok: false };
    this.runners.get(workerId)?.pause();
    this.deps.swarmRepo.updateWorker(workerId, { status: 'PAUSED' });
    this.deps.eventBus.publish({ topic: 'swarm.updated', source: 'swarm-orchestrator', payload: { swarmId, workerId, status: 'PAUSED' } });
    return { ok: true };
  }

  resumeWorker(swarmId: string, workerId: string): { ok: boolean } {
    const worker = this.deps.swarmRepo.getWorker(workerId);
    if (!worker || worker.swarmId !== swarmId || ['COMPLETED', 'FAILED', 'ABORTED'].includes(worker.status)) return { ok: false };
    const blocked = Boolean(worker.taskId && this.deps.tasksRepo?.getTaskById(worker.taskId)?.isReady === false);
    const nextStatus = blocked ? 'WAITING' : 'RUNNING';
    this.runners.get(workerId)?.resume();
    this.deps.swarmRepo.updateWorker(workerId, { status: nextStatus });
    this.deps.eventBus.publish({ topic: 'swarm.updated', source: 'swarm-orchestrator', payload: { swarmId, workerId, status: nextStatus } });
    return { ok: true };
  }

  async cancelWorker(swarmId: string, workerId: string): Promise<{ ok: boolean }> {
    const worker = this.deps.swarmRepo.getWorker(workerId);
    if (!worker || worker.swarmId !== swarmId) return { ok: false };
    this.mailboxUnsubs.get(workerId)?.();
    this.mailboxUnsubs.delete(workerId);
    this.runners.get(workerId)?.cancel('Worker cancelled');
    this.runners.delete(workerId);
    if (!['COMPLETED', 'FAILED', 'ABORTED'].includes(worker.status)) {
      this.deps.swarmRepo.updateWorker(workerId, { status: 'ABORTED', completedAt: new Date().toISOString() });
    }
    this.deps.eventBus.publish({ topic: 'swarm.updated', source: 'swarm-orchestrator', payload: { swarmId, workerId, status: 'ABORTED' } });
    await this.handleWorkerTerminal(swarmId);
    return { ok: true };
  }

  async revertWorker(swarmId: string, workerId: string): Promise<{ ok: boolean; restoredFiles: string[] }> {
    return revertWorkerHelper({
      swarmId, workerId, deps: this.deps, workerWorktrees: this.workerWorktrees,
      cancelWorker: (sId, wId) => this.cancelWorker(sId, wId),
    });
  }

  async cancelSwarm(swarmId: string): Promise<{ ok: boolean }> {
    return cancelSwarmHelper({
      swarmId, deps: this.deps, runners: this.runners, mailboxUnsubs: this.mailboxUnsubs,
      workerWorktrees: this.workerWorktrees, preservedWorktrees: this.preservedWorktrees,
    });
  }

  async resolveConflict(swarmId: string, input: ResolveConflictInput): Promise<SwarmSnapshot> {
    return resolveSwarmConflict({ swarmId, input, deps: this.deps, workerWorktrees: this.workerWorktrees, preservedWorktrees: this.preservedWorktrees });
  }

  getSwarm(swarmId: string): SwarmSnapshot | null {
    const session = this.deps.swarmRepo.getSession(swarmId);
    return session ? { session, workers: this.deps.swarmRepo.listWorkers(swarmId) } : null;
  }

  listSwarms(parentNodeId?: string): SwarmSnapshot[] {
    return this.deps.swarmRepo.listSessions(this.deps.projectId, parentNodeId).map((s) => ({ session: s, workers: this.deps.swarmRepo.listWorkers(s.id) }));
  }

  private checkSwarmBudget(swarmId: string): void {
    checkSwarmBudgetHelper({
      swarmId, deps: this.deps, guard: this.guard, runners: this.runners,
      mailboxUnsubs: this.mailboxUnsubs, workerWorktrees: this.workerWorktrees, preservedWorktrees: this.preservedWorktrees,
    });
  }

  private handleTaskUpdated(taskId?: string): void {
    if (!taskId || !this.deps.tasksRepo) return;
    const updatedTask = this.deps.tasksRepo.getTaskById(taskId);
    for (const [workerId, runner] of this.runners.entries()) {
      if (runner.status !== 'WAITING' || runner.waitingFor !== 'task_blocked') continue;
      const w = this.deps.swarmRepo.getWorker(workerId);
      const t = w?.taskId ? this.deps.tasksRepo.getTaskById(w.taskId) : null;
      if (t?.isReady) {
        const detail = updatedTask ? `Dependency "${updatedTask.title}" (${updatedTask.id}) is ${updatedTask.status}; task "${t.title}" (${t.id}) is ready.` : `Task "${t.title}" (${t.id}) is ready.`;
        runner.receiveTaskUpdate(detail);
        runner.wake('task_ready');
      }
    }
  }

  private async handleWorkerTerminal(swarmId: string): Promise<void> {
    const prev = this.finishingSwarms.get(swarmId) ?? Promise.resolve();
    const next = prev.then(async () => {
      await this.dispatchPendingWorkers(swarmId);
      await finishSwarmIfComplete({ swarmId, deps: this.deps, workerWorktrees: this.workerWorktrees, preservedWorktrees: this.preservedWorktrees });
    });
    this.finishingSwarms.set(swarmId, next);
    try { await next; } finally { if (this.finishingSwarms.get(swarmId) === next) this.finishingSwarms.delete(swarmId); }
  }

  dispose(): void {
    this.unsubTask();
    for (const unsub of this.mailboxUnsubs.values()) unsub();
    this.mailboxUnsubs.clear();
    for (const r of this.runners.values()) r.cancel('Disposed');
    this.runners.clear();
  }
}
