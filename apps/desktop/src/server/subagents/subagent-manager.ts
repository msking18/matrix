/**
 * @fileoverview Sub-agent lifecycle manager: background/foreground spawning,
 * completion receipts, sidebar persistence, live/follow-up user chat, cancel, revert,
 * bidirectional IPC mailbox routing, lossless artifact persistence, and worktree isolation.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { ChatMessage } from '../../../../../packages/shared-types/src/index.ts';
import type { AgentMessageKind, ProvenanceRepository } from '../../../../../packages/storage/src/index.ts';
import { deleteCheckpointDir, WorkspaceCheckpointer } from '../../../../../packages/sandbox/src/index.ts';
import type { SubAgentCancelResult, SubAgentRevertResult, SubAgentRunView, SubAgentSendMessageResult, SubAgentStepLog } from '../../ipc/rules-subagent-contracts.ts';
import { type FileSnapshotEntry, rollbackFileSnapshots } from '../turns/tools/agent-tools-executor.ts';
import type { SwarmArtifactStore } from '../swarm/swarm-artifact-store.ts';
import type { SendSwarmIpcResult, SwarmIpcMailbox } from '../swarm/swarm-ipc-mailbox.ts';
import type { SwarmWorkerWorktree, SwarmWorktreeCoordinator } from '../swarm/swarm-worktree-coordinator.ts';
import { resolveSubAgentModel, runSubAgentDelegation, type SubAgentDelegationParams } from './subagent-runner.ts';
import { buildCompletionReceipt, compactSubAgentToolOutput, SubAgentBatchTracker, type SubAgentBatchStatus, type SubAgentCompletionReceipt } from './subagent-completion.helper.ts';
import { attachSubAgentMailbox, persistSubAgentArtifact, provisionSubAgentWorktree, reconcileSubAgentWorktree, sendSubAgentIpc } from './subagent-ipc-worktree.helper.ts';

interface ActiveHandle { controller: AbortController; pendingUserInputs: string[]; donePromise: Promise<Record<string, unknown>>; run: SubAgentRunView; projectId: string; mailbox?: SwarmIpcMailbox; worktree?: SwarmWorkerWorktree; worktreeCoordinator?: SwarmWorktreeCoordinator; stopScopedProcesses?: (worktreePath: string) => Promise<void> | void; }
export type SubAgentSpawnParams = Omit<SubAgentDelegationParams, 'signal' | 'subagentId' | 'checkpointId' | 'consumeUserInputs' | 'onStep'> & {
  parentSignal?: AbortSignal; signal?: AbortSignal; background?: boolean; batchId?: string;
  eventBus?: { publish(evt: { topic: string; source: string; workspaceId?: string; payload: Record<string, unknown> }): unknown };
  isolation?: 'shared' | 'worktree'; artifactStore?: SwarmArtifactStore; mailbox?: SwarmIpcMailbox; worktreeCoordinator?: SwarmWorktreeCoordinator; stopScopedProcesses?: (worktreePath: string) => Promise<void> | void;
};
export interface SubAgentCompletionEvent { receipt: SubAgentCompletionReceipt; batchStatus: SubAgentBatchStatus; isBackground: boolean; parentTarget: SubAgentDelegationParams['parentTarget']; }
export interface SubAgentContinueDeps { projectId?: string; rt: SubAgentDelegationParams['rt']; settings?: SubAgentDelegationParams['settings']; emitProgress: SubAgentDelegationParams['emitProgress']; resolveAdapter: SubAgentDelegationParams['resolveAdapter']; executeTool: SubAgentDelegationParams['executeTool']; parentSignal?: AbortSignal; }
const MAX_PERSISTED = 50, MAX_TERMINAL = 20, clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Manages active, completed, and recently failed/aborted sub-agent runs for a workspace (and global Quick Chat). */
export class SubAgentManager {
  private workspaceDir = '';
  private globalStorePath = '';
  private readonly activeRuns = new Map<string, ActiveHandle>();
  private readonly completedRuns = new Map<string, SubAgentRunView>();
  private readonly globalRuns = new Map<string, SubAgentRunView>();
  private readonly recentTerminal = new Map<string, SubAgentRunView>();
  private readonly runProjects = new Map<string, string>();
  private readonly batchTracker = new SubAgentBatchTracker();
  private readonly completionListeners = new Set<(evt: SubAgentCompletionEvent) => void>();
  // DEV_COMPAT(MX-141): drop legacy imp- prefix check before v1.0.0 release
  private isQuickChatRun(run: Pick<SubAgentRunView, 'parentNodeId'>): boolean { return run.parentNodeId.startsWith('qc-') || run.parentNodeId.startsWith('imp-'); }
  private storePath(dir = this.workspaceDir): string { return join(resolve(dir), '.matrix', 'subagent-runs.json'); }
  private writeRunStore(filePath: string, runs: SubAgentRunView[]): void {
    try {
      mkdirSync(dirname(filePath), { recursive: true });
      const sorted = [...runs].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, MAX_PERSISTED);
      const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, JSON.stringify({ runs: sorted }, null, 2), 'utf8');
      renameSync(tmp, filePath);
    } catch { /* best-effort persistence */ }
  }
  private persist(): void {
    if (this.workspaceDir) {
      this.writeRunStore(this.storePath(), [...this.completedRuns.values(), ...this.recentTerminal.values()].filter((r) => !this.isQuickChatRun(r)));
    }
    if (this.globalStorePath) {
      this.writeRunStore(this.globalStorePath, [...this.globalRuns.values()]);
    }
  }
  private recordTerminal(run: SubAgentRunView): void { this.recentTerminal.set(run.subagentId, clone(run)); while (this.recentTerminal.size > MAX_TERMINAL) { const k = this.recentTerminal.keys().next().value; if (k) this.recentTerminal.delete(k); else break; } }
  private recordGlobal(run: SubAgentRunView): void {
    this.globalRuns.set(run.subagentId, clone(run));
    if (this.globalRuns.size > MAX_PERSISTED) {
      const sorted = [...this.globalRuns.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      this.globalRuns.clear();
      for (const r of sorted.slice(0, MAX_PERSISTED)) this.globalRuns.set(r.subagentId, r);
    }
  }

  onCompletion(listener: (evt: SubAgentCompletionEvent) => void): () => void { this.completionListeners.add(listener); return () => { this.completionListeners.delete(listener); }; }
  getPendingInputs(subagentId: string): string[] | undefined { return this.activeRuns.get(subagentId)?.pendingUserInputs; }

  /** Configures and hydrates the global Quick Chat sub-agent run trail store (survives restarts). */
  setGlobalStorePath(filePath: string): void {
    this.globalStorePath = filePath?.trim() ? resolve(filePath) : '';
    this.globalRuns.clear();
    if (!this.globalStorePath || !existsSync(this.globalStorePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.globalStorePath, 'utf8')) as { runs?: SubAgentRunView[] };
      for (const r of (parsed.runs ?? []).slice(0, MAX_PERSISTED)) {
        if (r?.subagentId && (r.status === 'COMPLETED' || r.status === 'ABORTED' || r.status === 'FAILED')) this.globalRuns.set(r.subagentId, r);
      }
    } catch { /* ignore corrupt store */ }
  }

  setWorkspaceDir(dir: string): void {
    this.workspaceDir = dir?.trim() ? resolve(dir) : '';
    this.completedRuns.clear(); this.recentTerminal.clear(); this.runProjects.clear();
    if (!this.workspaceDir || !existsSync(this.storePath())) return;
    try {
      const parsed = JSON.parse(readFileSync(this.storePath(), 'utf8')) as { runs?: SubAgentRunView[] };
      for (const r of (parsed.runs ?? []).slice(0, MAX_PERSISTED)) {
        if (!r?.subagentId) continue;
        if (r.status === 'COMPLETED') this.completedRuns.set(r.subagentId, r);
        else if (r.status === 'ABORTED' || r.status === 'FAILED') this.recordTerminal(r);
      }
    } catch { /* ignore corrupt store */ }
  }

  sendIpcMessage(subagentId: string, input: { to?: string; kind?: AgentMessageKind; summary: string; artifactIds?: string[]; filePaths?: string[]; maxPeerRounds?: number }): SendSwarmIpcResult {
    const handle = this.activeRuns.get(subagentId);
    const run = handle?.run ?? this.completedRuns.get(subagentId) ?? this.globalRuns.get(subagentId) ?? this.recentTerminal.get(subagentId);
    if (!run) throw new Error(`Sub-agent "${subagentId}" not found.`);
    return sendSubAgentIpc(handle?.mailbox, run, handle?.projectId ?? this.runProjects.get(subagentId) ?? 'default', input);
  }

  private launchRun(run: SubAgentRunView, params: SubAgentDelegationParams, opts: { parentSignal?: AbortSignal; batchId: string; isBackground: boolean; artifactStore?: SwarmArtifactStore; mailbox?: SwarmIpcMailbox; worktreeCoordinator?: SwarmWorktreeCoordinator; worktree?: SwarmWorkerWorktree; rootDir?: string; stopScopedProcesses?: (worktreePath: string) => Promise<void> | void }): ActiveHandle {
    const controller = new AbortController(), projectId = params.parentTarget.projectId || 'default', onAbort = () => controller.abort(opts.parentSignal?.reason);
    if (opts.parentSignal) { if (opts.parentSignal.aborted) onAbort(); else opts.parentSignal.addEventListener('abort', onAbort, { once: true }); }
    const handle: ActiveHandle = { controller, pendingUserInputs: [], donePromise: Promise.resolve({}), run, projectId, mailbox: opts.mailbox, worktree: opts.worktree, worktreeCoordinator: opts.worktreeCoordinator, stopScopedProcesses: opts.stopScopedProcesses };
    this.activeRuns.set(run.subagentId, handle); this.runProjects.set(run.subagentId, projectId);
    const detachMailbox = attachSubAgentMailbox(opts.mailbox, run, handle.pendingUserInputs);
    const baseTokens = Number(run.totalTokens || 0), baseCost = Number(run.costUsd || 0);
    handle.donePromise = runSubAgentDelegation({
      ...params, subagentId: run.subagentId, checkpointId: run.checkpointId, signal: controller.signal,
      budgetUsd: run.budgetUsd, budgetTokens: run.budgetTokens, maxSteps: run.maxSteps,
      getLiveBudget: () => ({ budgetUsd: run.budgetUsd, budgetTokens: run.budgetTokens, maxSteps: run.maxSteps }),
      onLiveUsage: (u) => { run.totalTokens = baseTokens + u.totalTokens; run.costUsd = baseCost + u.costUsd; },
      consumeUserInputs: () => handle.pendingUserInputs.splice(0),
      onStep: (step: SubAgentStepLog) => {
        run.steps.push(step);
        if (step.filePath && !run.editedFiles.includes(step.filePath)) run.editedFiles.push(step.filePath);
        if (step.kind === 'thought' && step.text) run.reasoningText = run.reasoningText ? `${run.reasoningText}\n${step.text}` : step.text;
      },
    }).then(async (res) => {
      run.provider = (res.provider as SubAgentRunView['provider']) ?? run.provider; run.modelId = typeof res.modelId === 'string' ? res.modelId : run.modelId;
      if (Array.isArray(res.editedFiles)) run.editedFiles = res.editedFiles.map(String);
      run.totalTokens = baseTokens + Number(res.totalTokens ?? 0); run.costUsd = baseCost + Number(res.costUsd ?? 0);
      if (res.summary) run.summary = String(res.summary); if (res.reasoningText) run.reasoningText = String(res.reasoningText); if (res.error) run.error = String(res.error);
      if (opts.worktree && opts.worktreeCoordinator && opts.rootDir && res.ok) {
        const rec = await reconcileSubAgentWorktree({ coordinator: opts.worktreeCoordinator, workspaceDir: opts.rootDir, projectId, worktree: opts.worktree, provRepo: params.rt?.provRepo, stopScopedProcesses: opts.stopScopedProcesses });
        if (rec.status === 'CONFLICT') { res.ok = false; res.status = 'FAILED'; run.error = `Merge conflict in: ${rec.conflictFiles.join(', ')}`; res.error = run.error; }
      }
      run.completedAt = new Date().toISOString(); this.activeRuns.delete(run.subagentId);
      if (res.ok) { run.status = 'COMPLETED'; run.messages.push({ role: 'assistant', content: run.summary || '(no output)', ...(run.reasoningText ? { reasoningText: run.reasoningText } : {}), createdAt: run.completedAt }); }
      else { run.status = res.status === 'ABORTED' ? 'ABORTED' : 'FAILED'; }
      persistSubAgentArtifact(opts.artifactStore, projectId, run, res);
      if (this.isQuickChatRun(run)) { this.completedRuns.delete(run.subagentId); this.recentTerminal.delete(run.subagentId); this.recordGlobal(run); }
      else if (res.ok) { this.completedRuns.set(run.subagentId, clone(run)); }
      else { this.completedRuns.delete(run.subagentId); this.recordTerminal(run); }
      this.persist();
      const receipt = buildCompletionReceipt(run, res, opts.batchId, params.rt?.workspaceDir || this.workspaceDir);
      const batchStatus = this.batchTracker.recordCompletion(receipt);
      params.emitProgress?.(`Sub-agent (${run.role}) receipt`, { state: 'SUBAGENT_RECEIPT', subagentId: run.subagentId, childNodeId: res.childNodeId, status: run.status, receipt, batchStatus });
      if (run.status === 'FAILED') {
        try { params.eventBus?.publish({ topic: 'subagent.failed', source: 'subagent-manager', ...(params.rt?.workspaceDir ? { workspaceId: params.rt.workspaceDir } : {}), payload: { subagentId: run.subagentId, role: run.role, nodeId: run.parentNodeId, error: run.error } }); } catch { /* non-fatal */ }
      }
      for (const listener of this.completionListeners) { try { listener({ receipt, batchStatus, isBackground: opts.isBackground, parentTarget: params.parentTarget }); } catch { /* ignore */ } }
      return JSON.parse(compactSubAgentToolOutput(res, receipt, batchStatus)) as Record<string, unknown>;
    }).finally(() => { opts.parentSignal?.removeEventListener('abort', onAbort); detachMailbox?.(); });
    return handle;
  }

  async spawn(params: SubAgentSpawnParams): Promise<Record<string, unknown>> {
    const subagentId = `sub-${randomUUID().slice(0, 12)}`, checkpointId = `ckpt-${subagentId}`, createdAt = new Date().toISOString(), role = params.role?.trim() || 'subagent';
    const resolved = resolveSubAgentModel(params.settings, role, { provider: params.parentTarget.provider, modelId: params.parentTarget.modelId, apiKeyId: params.parentTarget.apiKeyId, thinkingLevel: params.thinkingLevel }, params.projectOverrides);
    const batchId = params.batchId?.trim() || `batch-${subagentId}`, isBackground = Boolean(params.background), parentNodeId = params.parentTarget.nodeId ?? 'root';
    const run: SubAgentRunView = {
      subagentId, parentNodeId, role, provider: resolved.provider, modelId: resolved.modelId, apiKeyId: resolved.apiKeyId ?? (resolved.provider === params.parentTarget.provider ? params.parentTarget.apiKeyId : null) ?? null,
      task: params.task.trim(), status: 'RUNNING', checkpointId, editedFiles: [], totalTokens: 0, costUsd: 0,
      summary: '', reasoningText: '', reverted: false, steps: [], messages: [{ role: 'user', content: params.task.trim(), createdAt }], createdAt,
      isolation: params.isolation ?? 'shared',
      ...(params.budgetUsd !== undefined ? { budgetUsd: params.budgetUsd } : {}),
      ...(params.budgetTokens !== undefined ? { budgetTokens: params.budgetTokens } : {}),
      ...(params.maxSteps !== undefined ? { maxSteps: params.maxSteps } : {}),
      isBackground,
      fastPath: Boolean(params.fastPath),
      ...(params.parentTurnId ? { parentTurnId: params.parentTurnId } : {}),
      batchId,
    };
    let worktree: SwarmWorkerWorktree | undefined, effectiveRt = params.rt, rootDir = params.rt?.workspaceDir || this.workspaceDir;
    if (params.isolation === 'worktree') {
      worktree = await provisionSubAgentWorktree(params.worktreeCoordinator, rootDir, run);
      effectiveRt = effectiveRt ? { ...effectiveRt, workspaceDir: worktree.worktreePath, memoryWorkspaceDir: rootDir, isSharedTree: false } : { workspaceDir: worktree.worktreePath, memoryWorkspaceDir: rootDir, isSharedTree: false };
    }
    this.batchTracker.registerSpawn(batchId, parentNodeId);
    const handle = this.launchRun(run, { ...params, rt: effectiveRt } as SubAgentDelegationParams, { parentSignal: isBackground ? undefined : (params.parentSignal ?? params.signal), batchId, isBackground, artifactStore: params.artifactStore, mailbox: params.mailbox, worktreeCoordinator: params.worktreeCoordinator, worktree, rootDir, stopScopedProcesses: params.stopScopedProcesses });
    if (isBackground) return { ok: true, status: 'RUNNING', subagentId, childNodeId: subagentId, batchId, checkpointId, role, message: 'Sub-agent started in background; completion confirmation will notify parent automatically.' };
    return handle.donePromise;
  }

  list(parentNodeId?: string, includeTerminal = false): SubAgentRunView[] {
    const byId = new Map<string, SubAgentRunView>();
    const add = (r: SubAgentRunView) => {
      if (r.dismissed) return;
      if (parentNodeId && r.parentNodeId !== parentNodeId) return;
      if (!includeTerminal && r.status !== 'COMPLETED' && r.status !== 'RUNNING') return;
      if (!byId.has(r.subagentId)) byId.set(r.subagentId, r);
    };
    for (const h of this.activeRuns.values()) add(h.run);
    for (const r of this.completedRuns.values()) add(r);
    for (const r of this.globalRuns.values()) add(r);
    if (includeTerminal) for (const r of this.recentTerminal.values()) add(r);
    return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(clone);
  }
  dismiss(subagentId: string): boolean {
    if (this.activeRuns.has(subagentId)) return false;
    const exists = this.completedRuns.has(subagentId) || this.globalRuns.has(subagentId) || this.recentTerminal.has(subagentId);
    if (!exists) return false;
    this.completedRuns.delete(subagentId);
    this.globalRuns.delete(subagentId);
    this.recentTerminal.delete(subagentId);
    this.runProjects.delete(subagentId);
    this.persist();
    return true;
  }
  async cancelForParent(parentNodeId: string): Promise<number> {
    const ids = [...this.activeRuns.values()].filter((h) => h.run.parentNodeId === parentNodeId).map((h) => h.run.subagentId);
    await Promise.all(ids.map((id) => this.cancel(id)));
    return ids.length;
  }
  get(subagentId: string): SubAgentRunView | null {
    const r = this.activeRuns.get(subagentId)?.run ?? this.completedRuns.get(subagentId) ?? this.globalRuns.get(subagentId) ?? this.recentTerminal.get(subagentId);
    return r ? clone(r) : null;
  }

  check(subagentId?: string, parentNodeId?: string): Record<string, unknown> {
    if (subagentId) {
      const r = this.get(subagentId);
      if (!r) return { ok: false, error: `Sub-agent "${subagentId}" not found.` };
      return { ok: true, subagentId: r.subagentId, status: r.status, role: r.role, provider: r.provider, modelId: r.modelId, editedFiles: r.editedFiles, summary: r.summary.slice(0, 1200), error: r.error, reverted: r.reverted, isolation: r.isolation, worktreePath: r.worktreePath, outputArtifactId: r.outputArtifactId };
    }
    return { ok: true, runs: this.list(parentNodeId).map((r) => ({ subagentId: r.subagentId, status: r.status, role: r.role, editedFiles: r.editedFiles, summary: r.summary.slice(0, 400), reverted: r.reverted, isolation: r.isolation, outputArtifactId: r.outputArtifactId })) };
  }

  async cancel(subagentId: string, opts?: { revert?: boolean; workspaceDir?: string; provRepo?: ProvenanceRepository; projectId?: string }): Promise<SubAgentCancelResult> {
    const handle = this.activeRuns.get(subagentId); let cancelled = false;
    if (handle) {
      cancelled = true; handle.controller.abort(Object.assign(new Error('Sub-agent cancelled'), { name: 'AbortError' }));
      await Promise.race([handle.donePromise, new Promise((r) => setTimeout(r, 2500))]);
      if (handle.worktree && handle.worktreeCoordinator) await handle.worktreeCoordinator.cleanupWorktrees({ workspaceDir: opts?.workspaceDir ?? (handle.worktree.rootWorkspaceDir || this.workspaceDir), workers: [handle.worktree], stopScopedProcesses: handle.stopScopedProcesses });
      this.activeRuns.delete(subagentId); this.completedRuns.delete(subagentId);
    }
    const wsDir = opts?.workspaceDir ?? this.workspaceDir;
    if (opts?.revert && wsDir) { const rev = await this.revert(subagentId, { workspaceDir: wsDir, provRepo: opts.provRepo, projectId: opts.projectId }); return { ok: true, subagentId, cancelled, reverted: true, restoredFiles: rev.restoredFiles }; }
    return { ok: true, subagentId, cancelled };
  }

  async revert(subagentId: string, deps: { workspaceDir: string; provRepo?: ProvenanceRepository; projectId?: string }): Promise<SubAgentRevertResult> {
    const run = this.get(subagentId); if (!run) throw new Error(`Sub-agent "${subagentId}" not found.`);
    if (this.activeRuns.has(subagentId)) await this.cancel(subagentId);
    const wsDir = resolve(deps.workspaceDir), ckptId = run.checkpointId, ckptDir = join(wsDir, '.matrix', 'checkpoints', ckptId), restored = new Set<string>();
    if (existsSync(join(ckptDir, 'files.json'))) { try { for (const e of JSON.parse(readFileSync(join(ckptDir, 'files.json'), 'utf8')) as FileSnapshotEntry[]) if (e?.filePath) restored.add(e.filePath); } catch { /* ignore */ } rollbackFileSnapshots(wsDir, ckptId); }
    if (existsSync(join(ckptDir, 'manifest.json'))) { try { const m = JSON.parse(readFileSync(join(ckptDir, 'manifest.json'), 'utf8')) as { files?: Array<{ path?: string }> }; for (const f of m.files ?? []) if (f?.path) restored.add(f.path); } catch { /* ignore */ } new WorkspaceCheckpointer().rollbackToCheckpoint(wsDir, ckptId); }
    try { deleteCheckpointDir(wsDir, ckptId, { sweep: true }); } catch { /* best-effort checkpoint cleanup */ }
    let revertedSpans = 0;
    if (deps.provRepo && deps.projectId) for (const s of deps.provRepo.listProjectSpans(deps.projectId)) if (s.conversationNodeId === subagentId && s.status === 'DIRTY') { deps.provRepo.updateSpanStatus(s.id, 'REVERTED'); revertedSpans++; }
    const restoredFiles = [...restored], stored = this.completedRuns.get(subagentId) ?? this.recentTerminal.get(subagentId);
    if (stored) { stored.reverted = true; stored.restoredFiles = restoredFiles; if (this.completedRuns.has(subagentId)) this.persist(); }
    return { ok: true, subagentId, checkpointId: ckptId, restoredFiles, revertedSpans };
  }
  async sendMessage(subagentId: string, prompt: string, continueDeps: SubAgentContinueDeps): Promise<SubAgentSendMessageResult> {
    const trimmed = prompt?.trim(); if (!trimmed) throw new Error('Sub-agent message prompt must be non-empty.');
    const now = new Date().toISOString(), active = this.activeRuns.get(subagentId);
    if (active) {
      active.pendingUserInputs.push(trimmed); active.run.messages.push({ role: 'user', content: trimmed, createdAt: now });
      active.run.steps.push({ seq: active.run.steps.length + 1, kind: 'user', text: trimmed, createdAt: now });
      return { ok: true, subagentId, mode: 'injected', run: clone(active.run) };
    }
    const completed = this.completedRuns.get(subagentId); if (!completed) throw new Error(`Sub-agent "${subagentId}" not found or cannot accept messages.`);
    this.completedRuns.delete(subagentId);
    const priorMessages: ChatMessage[] = completed.messages.map((m) => ({ role: m.role, content: m.content }));
    completed.status = 'RUNNING'; completed.completedAt = undefined;
    completed.messages.push({ role: 'user', content: trimmed, createdAt: now }); completed.steps.push({ seq: completed.steps.length + 1, kind: 'user', text: trimmed, createdAt: now });
    const handle = this.launchRun(completed, { ...continueDeps, task: trimmed, role: completed.role, priorMessages, depth: 0, parentTarget: { mode: 'project', projectId: continueDeps.projectId, nodeId: completed.parentNodeId, provider: completed.provider, modelId: completed.modelId, apiKeyId: completed.apiKeyId ?? null } }, { parentSignal: continueDeps.parentSignal, batchId: `cont-${subagentId}`, isBackground: false });
    await handle.donePromise; return { ok: true, subagentId, mode: 'continued', run: this.get(subagentId) ?? clone(completed) };
  }
  updateBudget(subagentId: string, patch: { budgetUsd?: number | null; budgetTokens?: number | null; maxSteps?: number }): { ok: boolean; run?: SubAgentRunView } {
    const active = this.activeRuns.get(subagentId);
    if (!active) return { ok: false };
    if (patch.budgetUsd !== undefined) active.run.budgetUsd = patch.budgetUsd;
    if (patch.budgetTokens !== undefined) active.run.budgetTokens = patch.budgetTokens;
    if (patch.maxSteps !== undefined) active.run.maxSteps = patch.maxSteps;
    return { ok: true, run: clone(active.run) };
  }
  abortAll(): void { for (const h of this.activeRuns.values()) h.controller.abort(Object.assign(new Error('All sub-agents aborted'), { name: 'AbortError' })); }
}
