/**
 * @fileoverview Swarm worker execution loop with byte-stable prefix caching,
 * zero-cost reactive WAITING states, USD/token budget caps, and lossless artifact saving.
 */
import type { ChatMessage, NormalizedToolCall } from '../../../../../packages/shared-types/src/index.ts';
import type { SwarmRepository, SwarmWorkerRecord, SwarmWorkerStatus } from '../../../../../packages/storage/src/index.ts';
import type { SwarmIpcEnvelope } from './swarm-ipc-mailbox.ts';
import type { SwarmWorkerRunParams } from './swarm-types.ts';
import {
  buildWorkerToolContext, computeUsageDelta, drainRunnerContextDeltas,
  hasIncompleteBlockers, normalizeAgentRole, SWARM_WORKER_TOOLS,
} from './swarm-worker-runner.helper.ts';

export type SwarmWaitReason = 'task_blocked' | 'message_yield' | 'paused' | null;

export class SwarmWorkerRunner {
  private waitResolver: ((reason?: string) => void) | null = null;
  private waitReason: SwarmWaitReason = null;
  private isPaused = false;
  private isCancelled = false;
  private cancelReason = '';
  private currentStatus: SwarmWorkerStatus = 'QUEUED';
  private readonly pendingIpc: SwarmIpcEnvelope[] = [];
  private readonly pendingHuman: string[] = [];
  private readonly pendingTask: string[] = [];
  private readonly abortController?: AbortController;

  constructor(abortController?: AbortController) { this.abortController = abortController; }

  get status(): SwarmWorkerStatus { return this.currentStatus; }
  get waitingFor(): SwarmWaitReason { return this.waitReason; }

  wake(reason?: string): void {
    if (this.waitResolver) {
      const res = this.waitResolver;
      this.waitResolver = null;
      res(reason);
    }
  }

  pause(): void { this.isPaused = true; }
  resume(): void { this.isPaused = false; this.wake('resumed'); }
  cancel(reason = 'Worker cancelled'): void {
    this.isCancelled = true;
    this.cancelReason = reason;
    if (this.abortController && !this.abortController.signal.aborted) this.abortController.abort(new Error(reason));
    this.wake('cancelled');
  }

  receiveIpc(env: SwarmIpcEnvelope): void { this.pendingIpc.push(env); }
  receiveHumanMessage(text: string): void { this.pendingHuman.push(text); }
  receiveTaskUpdate(update: string): void { this.pendingTask.push(update); }

  private waitForWake(): Promise<string | undefined> {
    if (this.isCancelled) return Promise.resolve('cancelled');
    return new Promise((resolve) => { this.waitResolver = resolve; });
  }

  private setStatus(
    worker: SwarmWorkerRecord, repo: SwarmRepository, params: SwarmWorkerRunParams,
    status: SwarmWorkerStatus, reason: SwarmWaitReason,
  ): void {
    this.waitReason = reason;
    this.currentStatus = status;
    repo.updateWorker(worker.id, { status });
    params.onStatusChange?.(status);
  }

  async runWorkerLoop(params: SwarmWorkerRunParams): Promise<void> {
    const { session, worker, swarmRepo, tasksRepo, artifactStore, admissionGuard, resolveAdapter } = params;
    let totalTokens = 0;
    let costUsd = 0;
    const editedFiles = new Set<string>();

    try {
      while (worker.taskId && tasksRepo && hasIncompleteBlockers(tasksRepo, worker.taskId)) {
        if (this.isCancelled || params.signal?.aborted) {
          return this.abort(worker, swarmRepo, params, undefined, totalTokens, costUsd, Array.from(editedFiles));
        }
        this.setStatus(worker, swarmRepo, params, this.isPaused ? 'PAUSED' : 'WAITING', this.isPaused ? 'paused' : 'task_blocked');
        await this.waitForWake();
        this.waitReason = null;
      }
      if (this.isCancelled || params.signal?.aborted) {
        return this.abort(worker, swarmRepo, params, undefined, totalTokens, costUsd, Array.from(editedFiles));
      }

      const initialSession = swarmRepo.getSession(session.id) ?? session;
      const initBudget = admissionGuard.checkBudget(initialSession);
      if (!initBudget.ok) return this.abort(worker, swarmRepo, params, initBudget.reason, totalTokens, costUsd, Array.from(editedFiles));

      const syncedFiles = params.syncUpstreamFiles ? await params.syncUpstreamFiles().catch(() => []) : [];
      this.setStatus(worker, swarmRepo, params, 'RUNNING', null);
      const messages: ChatMessage[] = [{ role: 'system', content: params.systemPrompt ?? `You are ${worker.name}, role: ${worker.role}.`, cacheBreakpoint: true }];
      const initialPrompt = params.taskPrompt ?? `Execute ${worker.taskId ?? worker.role}`;
      const syncedNote = syncedFiles.length > 0 ? `Synced upstream dependency files into this worktree: ${syncedFiles.join(', ')}` : '';
      const initialDelta = [syncedNote, drainRunnerContextDeltas(this.pendingIpc, this.pendingHuman, this.pendingTask)].filter(Boolean).join('\n\n');
      messages.push({ role: 'user', content: initialDelta ? `<turn_context>\n${initialDelta}\n</turn_context>\n\n${initialPrompt}` : initialPrompt });

      const provider = params.provider ?? 'gemini';
      const modelId = params.modelId ?? 'gemini-2.5-flash';
      const tools = params.tools ?? (params.executeTool ? SWARM_WORKER_TOOLS : []);
      const toolCtx = buildWorkerToolContext(params);
      let fullOutput = '';
      let fullReasoning = '';

      for (let step = 0; step < 16; step++) {
        if (this.isCancelled || params.signal?.aborted) return this.abort(worker, swarmRepo, params, undefined, totalTokens, costUsd, Array.from(editedFiles));
        while (this.isPaused) {
          this.setStatus(worker, swarmRepo, params, 'PAUSED', 'paused');
          await this.waitForWake();
          this.waitReason = null;
          if (this.isCancelled || params.signal?.aborted) return this.abort(worker, swarmRepo, params, undefined, totalTokens, costUsd, Array.from(editedFiles));
        }
        if (this.currentStatus !== 'RUNNING') this.setStatus(worker, swarmRepo, params, 'RUNNING', null);

        const midDelta = step > 0 ? drainRunnerContextDeltas(this.pendingIpc, this.pendingHuman, this.pendingTask) : '';
        if (midDelta) messages.push({ role: 'user', content: `<turn_context>\n${midDelta}\n</turn_context>` });

        const resolved = resolveAdapter ? await resolveAdapter(provider, params.apiKeyId) : undefined;
        const adapter = resolved?.adapter;
        let stepText = '';
        const toolCalls: NormalizedToolCall[] = [];

        if (!adapter?.chatStream) throw new Error('No LLM adapter available for swarm worker');
        for await (const chunk of adapter.chatStream({ modelId, role: normalizeAgentRole(worker.role), messages, tools, ...(params.maxOutputTokens ? { maxOutputTokens: params.maxOutputTokens } : {}) }, resolved?.apiKeyId ?? null, params.signal)) {
          if (chunk.type === 'text' && chunk.text) { stepText += chunk.text; fullOutput += chunk.text; }
          else if (chunk.type === 'thought') { fullReasoning += (chunk.text ?? chunk.reasoningContent ?? ''); }
          else if (chunk.type === 'tool_call' && chunk.toolCall) { toolCalls.push(chunk.toolCall); }
          else if (chunk.type === 'usage' && chunk.usage) {
            const { deltaTokens, deltaUsd } = computeUsageDelta(chunk.usage, provider, modelId, resolved?.isFreeTier);
            totalTokens += deltaTokens;
            costUsd = Math.round((costUsd + deltaUsd) * 1e10) / 1e10;
            swarmRepo.addSpend(session.id, deltaUsd, deltaTokens);
            params.onSpend?.(deltaUsd, deltaTokens);
            const s = swarmRepo.getSession(session.id);
            const b = s ? admissionGuard.checkBudget(s) : { ok: true };
            if (!b.ok) return this.abort(worker, swarmRepo, params, b.reason, totalTokens, costUsd, Array.from(editedFiles));
          }
        }

        if (toolCalls.length === 0) break;
        messages.push({ role: 'assistant', content: stepText, toolCalls });
        let shouldYield = false;
        for (const tc of toolCalls) {
          const callId = tc.id ?? (tc as { callId?: string }).callId ?? tc.name;
          if (tc.name === 'wait_for_message' || tc.name === 'yield') {
            shouldYield = true;
            messages.push({ role: 'tool', toolCallId: callId, toolName: tc.name, content: 'Waiting for reply...' });
          } else if (params.executeTool) {
            const res = await params.executeTool(toolCtx, tc);
            if (res.editedFile) editedFiles.add(res.editedFile);
            messages.push({ role: 'tool', toolCallId: callId, toolName: tc.name, content: res.output });
          }
        }
        if (shouldYield) {
          if (this.isCancelled || params.signal?.aborted) return this.abort(worker, swarmRepo, params, undefined, totalTokens, costUsd, Array.from(editedFiles));
          this.setStatus(worker, swarmRepo, params, 'WAITING', 'message_yield');
          await this.waitForWake();
          this.waitReason = null;
          if (this.isCancelled || params.signal?.aborted) return this.abort(worker, swarmRepo, params, undefined, totalTokens, costUsd, Array.from(editedFiles));
        }
      }

      let outputArtifactId: string | null = null;
      if (artifactStore) {
        const art = artifactStore.save({ projectId: session.projectId, swarmId: session.id, ownerAgentId: worker.id, kind: 'output', title: `${worker.name} Output`, content: fullOutput || 'Completed' });
        outputArtifactId = art.id;
        if (fullReasoning) artifactStore.save({ projectId: session.projectId, swarmId: session.id, ownerAgentId: worker.id, kind: 'reasoning', title: `${worker.name} Reasoning`, content: fullReasoning });
      }

      this.currentStatus = 'COMPLETED';
      const updated = swarmRepo.updateWorker(worker.id, { status: 'COMPLETED', totalTokens, costUsd, editedFiles: Array.from(editedFiles), outputArtifactId, completedAt: new Date().toISOString() });
      if (worker.taskId && tasksRepo) {
        try {
          const assignedTask = tasksRepo.getTaskById(worker.taskId);
          if (assignedTask && !['completed', 'skipped'].includes(assignedTask.status)) {
            const resultSummary = (fullOutput.trim() || `Completed by @${worker.name}`).slice(0, 300);
            tasksRepo.updateTask(worker.taskId, { status: 'completed', resultSummary });
            params.eventBus?.publish({
              topic: 'task.updated',
              source: 'swarm-worker',
              ...(params.workspaceId ? { workspaceId: params.workspaceId } : {}),
              payload: { projectId: session.projectId, taskId: worker.taskId, action: 'update', status: 'completed' },
            });
          }
        } catch { /* best-effort task auto-completion */ }
      }
      params.onStatusChange?.('COMPLETED');
      params.onComplete?.(updated);
    } catch (err: unknown) {
      if (this.isCancelled || params.signal?.aborted) return this.abort(worker, swarmRepo, params, undefined, totalTokens, costUsd, Array.from(editedFiles));
      const msg = err instanceof Error ? err.message : String(err ?? 'Worker execution failed');
      this.currentStatus = 'FAILED';
      const updated = swarmRepo.updateWorker(worker.id, { status: 'FAILED', error: msg, totalTokens, costUsd, editedFiles: Array.from(editedFiles), completedAt: new Date().toISOString() });
      this.markTaskBlocked(worker, tasksRepo, session.projectId, params, 'failed', msg);
      params.eventBus?.publish({ topic: 'swarm.worker.failed', source: 'swarm-worker', ...(params.workspaceId ? { workspaceId: params.workspaceId } : {}), payload: { swarmId: session.id, workerId: worker.id, workerName: worker.name, taskId: worker.taskId, error: msg.slice(0, 400) } });
      params.onStatusChange?.('FAILED');
      params.onComplete?.(updated);
    } finally {
      params.fileLeaseGuard?.releaseRun(`swarm-worker-${worker.id}`);
    }
  }

  private markTaskBlocked(worker: SwarmWorkerRecord, tasksRepo: SwarmWorkerRunParams['tasksRepo'], projectId: string, params: SwarmWorkerRunParams, verb: string, errText: string): void {
    if (!worker.taskId || !tasksRepo) return;
    try {
      const assigned = tasksRepo.getTaskById(worker.taskId);
      if (assigned && !['completed', 'skipped'].includes(assigned.status)) {
        const resultSummary = `Worker @${worker.name} ${verb}: ${errText}`.slice(0, 300);
        tasksRepo.updateTask(worker.taskId, { status: 'blocked', resultSummary });
        params.eventBus?.publish({ topic: 'task.updated', source: 'swarm-worker', ...(params.workspaceId ? { workspaceId: params.workspaceId } : {}), payload: { projectId, taskId: worker.taskId, action: 'update', status: 'blocked' } });
      }
    } catch { /* best-effort task block propagation */ }
  }

  private abort(
    worker: SwarmWorkerRecord, repo: SwarmRepository, params: SwarmWorkerRunParams,
    err?: string, totalTokens = 0, costUsd = 0, editedFiles: string[] = [],
  ): void {
    this.waitReason = null;
    this.currentStatus = 'ABORTED';
    const errMsg = err || this.cancelReason || 'Aborted';
    const updated = repo.updateWorker(worker.id, { status: 'ABORTED', error: errMsg, totalTokens, costUsd, editedFiles, completedAt: new Date().toISOString() });
    this.markTaskBlocked(worker, params.tasksRepo, params.session.projectId, params, 'aborted', errMsg);
    params.onStatusChange?.('ABORTED');
    params.onComplete?.(updated);
  }
}
