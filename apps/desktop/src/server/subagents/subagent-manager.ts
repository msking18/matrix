/**
 * @fileoverview Sub-agent lifecycle manager: background/foreground spawning,
 * completion receipts, sidebar persistence, live/follow-up user chat, cancel, and revert.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { ChatMessage } from '../../../../../packages/shared-types/src/index.ts';
import type { ProvenanceRepository } from '../../../../../packages/storage/src/index.ts';
import { WorkspaceCheckpointer } from '../../../../../packages/sandbox/src/index.ts';
import type { SubAgentCancelResult, SubAgentRevertResult, SubAgentRunView, SubAgentSendMessageResult, SubAgentStepLog } from '../../ipc/rules-subagent-contracts.ts';
import { type FileSnapshotEntry, rollbackFileSnapshots } from '../turns/agent-tools-executor.ts';
import { resolveSubAgentModel, runSubAgentDelegation, type SubAgentDelegationParams } from './subagent-runner.ts';
import { buildCompletionReceipt, compactSubAgentToolOutput, SubAgentBatchTracker, type SubAgentBatchStatus, type SubAgentCompletionReceipt } from './subagent-completion.helper.ts';

interface ActiveHandle { controller: AbortController; pendingUserInputs: string[]; donePromise: Promise<Record<string, unknown>>; run: SubAgentRunView; }

export type SubAgentSpawnParams = Omit<SubAgentDelegationParams, 'signal' | 'subagentId' | 'checkpointId' | 'consumeUserInputs' | 'onStep'> & { parentSignal?: AbortSignal; signal?: AbortSignal; background?: boolean; batchId?: string };
export interface SubAgentCompletionEvent { receipt: SubAgentCompletionReceipt; batchStatus: SubAgentBatchStatus; isBackground: boolean; parentTarget: SubAgentDelegationParams['parentTarget']; }
export interface SubAgentContinueDeps { projectId?: string; rt: SubAgentDelegationParams['rt']; settings?: SubAgentDelegationParams['settings']; emitProgress: SubAgentDelegationParams['emitProgress']; resolveAdapter: SubAgentDelegationParams['resolveAdapter']; executeTool: SubAgentDelegationParams['executeTool']; parentSignal?: AbortSignal; }

const MAX_PERSISTED = 50, MAX_TERMINAL = 20;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Manages active, completed, and recently failed/aborted sub-agent runs for a workspace. */
export class SubAgentManager {
  private workspaceDir = '';
  private readonly activeRuns = new Map<string, ActiveHandle>();
  private readonly completedRuns = new Map<string, SubAgentRunView>();
  private readonly recentTerminal = new Map<string, SubAgentRunView>();
  private readonly batchTracker = new SubAgentBatchTracker();
  private readonly completionListeners = new Set<(evt: SubAgentCompletionEvent) => void>();

  private storePath(dir = this.workspaceDir): string { return join(resolve(dir), '.matrix', 'subagent-runs.json'); }
  private persist(): void {
    if (!this.workspaceDir) return; const p = this.storePath(); mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify({ runs: [...this.completedRuns.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, MAX_PERSISTED) }, null, 2), 'utf8');
  }
  private recordTerminal(run: SubAgentRunView): void { this.recentTerminal.set(run.subagentId, clone(run)); while (this.recentTerminal.size > MAX_TERMINAL) { const k = this.recentTerminal.keys().next().value; if (k) this.recentTerminal.delete(k); else break; } }

  /** Subscribes to sub-agent completion receipts (`2b` / `2a` parent notifications). */
  onCompletion(listener: (evt: SubAgentCompletionEvent) => void): () => void { this.completionListeners.add(listener); return () => { this.completionListeners.delete(listener); }; }

  /** Switches active workspace and reloads persisted completed sub-agent runs. */
  setWorkspaceDir(dir: string): void {
    this.workspaceDir = dir?.trim() ? resolve(dir) : '';
    this.completedRuns.clear(); this.recentTerminal.clear();
    if (!this.workspaceDir || !existsSync(this.storePath())) return;
    try {
      const parsed = JSON.parse(readFileSync(this.storePath(), 'utf8')) as { runs?: SubAgentRunView[] };
      for (const r of (parsed.runs ?? []).slice(0, MAX_PERSISTED)) if (r?.subagentId && r.status === 'COMPLETED') this.completedRuns.set(r.subagentId, r);
    } catch { /* ignore corrupt store */ }
  }

  private launchRun(run: SubAgentRunView, params: SubAgentDelegationParams, opts: { parentSignal?: AbortSignal; batchId: string; isBackground: boolean }): ActiveHandle {
    const controller = new AbortController(), onAbort = () => controller.abort(opts.parentSignal?.reason);
    if (opts.parentSignal) { if (opts.parentSignal.aborted) onAbort(); else opts.parentSignal.addEventListener('abort', onAbort, { once: true }); }
    const handle: ActiveHandle = { controller, pendingUserInputs: [], donePromise: Promise.resolve({}), run };
    this.activeRuns.set(run.subagentId, handle);
    handle.donePromise = runSubAgentDelegation({
      ...params, subagentId: run.subagentId, checkpointId: run.checkpointId, signal: controller.signal,
      consumeUserInputs: () => handle.pendingUserInputs.splice(0),
      onStep: (step: SubAgentStepLog) => {
        run.steps.push(step);
        if (step.filePath && !run.editedFiles.includes(step.filePath)) run.editedFiles.push(step.filePath);
        if (step.kind === 'thought' && step.text) run.reasoningText = run.reasoningText ? `${run.reasoningText}\n${step.text}` : step.text;
      },
    }).then((res) => {
      run.provider = (res.provider as SubAgentRunView['provider']) ?? run.provider;
      run.modelId = typeof res.modelId === 'string' ? res.modelId : run.modelId;
      if (Array.isArray(res.editedFiles)) run.editedFiles = res.editedFiles.map(String);
      run.totalTokens += Number(res.totalTokens ?? 0); run.costUsd += Number(res.costUsd ?? 0);
      if (typeof res.summary === 'string' && res.summary) run.summary = res.summary;
      if (typeof res.reasoningText === 'string' && res.reasoningText) run.reasoningText = res.reasoningText;
      if (typeof res.error === 'string') run.error = res.error;
      run.completedAt = new Date().toISOString();
      this.activeRuns.delete(run.subagentId);
      if (res.ok) {
        run.status = 'COMPLETED';
        run.messages.push({ role: 'assistant', content: run.summary || '(no output)', ...(run.reasoningText ? { reasoningText: run.reasoningText } : {}), createdAt: run.completedAt });
        this.completedRuns.set(run.subagentId, clone(run));
      } else {
        run.status = res.status === 'ABORTED' ? 'ABORTED' : 'FAILED';
        this.completedRuns.delete(run.subagentId); this.recordTerminal(run);
      }
      this.persist();
      const receipt = buildCompletionReceipt(run, res, opts.batchId, params.rt?.workspaceDir || this.workspaceDir);
      const batchStatus = this.batchTracker.recordCompletion(receipt);
      params.emitProgress?.(`Sub-agent (${run.role}) receipt`, { state: 'SUBAGENT_RECEIPT', subagentId: run.subagentId, childNodeId: res.childNodeId, status: run.status, receipt, batchStatus });
      for (const listener of this.completionListeners) { try { listener({ receipt, batchStatus, isBackground: opts.isBackground, parentTarget: params.parentTarget }); } catch { /* ignore */ } }
      return JSON.parse(compactSubAgentToolOutput(res, receipt, batchStatus)) as Record<string, unknown>;
    }).finally(() => { opts.parentSignal?.removeEventListener('abort', onAbort); });
    return handle;
  }

  /** Spawns a sub-agent in foreground (default) or background (`background: true`). */
  async spawn(params: SubAgentSpawnParams): Promise<Record<string, unknown>> {
    const subagentId = `sub-${randomUUID().slice(0, 12)}`, checkpointId = `ckpt-${subagentId}`, createdAt = new Date().toISOString(), role = params.role?.trim() || 'subagent';
    const resolved = resolveSubAgentModel(params.settings, role, { provider: params.parentTarget.provider, modelId: params.parentTarget.modelId, thinkingLevel: params.thinkingLevel }, params.projectOverrides);
    const batchId = params.batchId?.trim() || `batch-${subagentId}`, isBackground = Boolean(params.background);
    const parentNodeId = params.parentTarget.nodeId ?? 'root';
    this.batchTracker.registerSpawn(batchId, parentNodeId);
    const run: SubAgentRunView = {
      subagentId, parentNodeId, role, provider: resolved.provider, modelId: resolved.modelId,
      task: params.task.trim(), status: 'RUNNING', checkpointId, editedFiles: [], totalTokens: 0, costUsd: 0,
      summary: '', reasoningText: '', reverted: false, steps: [], messages: [{ role: 'user', content: params.task.trim(), createdAt }], createdAt,
    };
    const handle = this.launchRun(run, params as SubAgentDelegationParams, { parentSignal: isBackground ? undefined : (params.parentSignal ?? params.signal), batchId, isBackground });
    if (isBackground) return { ok: true, status: 'RUNNING', subagentId, childNodeId: subagentId, batchId, checkpointId, role, message: 'Sub-agent started in background; completion confirmation will notify parent automatically.' };
    return handle.donePromise;
  }

  /** Lists RUNNING and COMPLETED sub-agent runs (and FAILED/ABORTED when `includeTerminal` is true). */
  list(parentNodeId?: string, includeTerminal = false): SubAgentRunView[] {
    const all = [...[...this.activeRuns.values()].map((h) => h.run), ...this.completedRuns.values(), ...(includeTerminal ? this.recentTerminal.values() : [])];
    return all.filter((r) => !parentNodeId || r.parentNodeId === parentNodeId).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(clone);
  }

  /** Removes a terminal (completed/failed/aborted) sub-agent run from the store/view. */
  dismiss(subagentId: string): boolean {
    if (this.activeRuns.has(subagentId)) return false;
    const removedCompleted = this.completedRuns.delete(subagentId), removedTerminal = this.recentTerminal.delete(subagentId);
    if (removedCompleted) this.persist();
    return removedCompleted || removedTerminal;
  }

  /** Cancels all active child sub-agents belonging to `parentNodeId`. */
  async cancelForParent(parentNodeId: string): Promise<number> {
    const ids = [...this.activeRuns.values()].filter((h) => h.run.parentNodeId === parentNodeId).map((h) => h.run.subagentId);
    await Promise.all(ids.map((id) => this.cancel(id)));
    return ids.length;
  }

  /** Fetches a single sub-agent run from active, completed, or recent terminal history. */
  get(subagentId: string): SubAgentRunView | null {
    const r = this.activeRuns.get(subagentId)?.run ?? this.completedRuns.get(subagentId) ?? this.recentTerminal.get(subagentId);
    return r ? clone(r) : null;
  }

  /** Returns concise status/editedFiles/summary for the parent agent's `check_subagent` tool. */
  check(subagentId?: string, parentNodeId?: string): Record<string, unknown> {
    if (subagentId) {
      const r = this.get(subagentId);
      if (!r) return { ok: false, error: `Sub-agent "${subagentId}" not found.` };
      return { ok: true, subagentId: r.subagentId, status: r.status, role: r.role, provider: r.provider, modelId: r.modelId, editedFiles: r.editedFiles, summary: r.summary.slice(0, 1200), error: r.error, reverted: r.reverted };
    }
    return { ok: true, runs: this.list(parentNodeId).map((r) => ({ subagentId: r.subagentId, status: r.status, role: r.role, editedFiles: r.editedFiles, summary: r.summary.slice(0, 400), reverted: r.reverted })) };
  }

  /** Cancels a running sub-agent and optionally reverts its workspace file edits. */
  async cancel(subagentId: string, opts?: { revert?: boolean; workspaceDir?: string; provRepo?: ProvenanceRepository; projectId?: string }): Promise<SubAgentCancelResult> {
    const handle = this.activeRuns.get(subagentId); let cancelled = false;
    if (handle) {
      cancelled = true; handle.controller.abort(Object.assign(new Error('Sub-agent cancelled'), { name: 'AbortError' }));
      await Promise.race([handle.donePromise, new Promise((r) => setTimeout(r, 2500))]);
      this.activeRuns.delete(subagentId); this.completedRuns.delete(subagentId);
    }
    const wsDir = opts?.workspaceDir ?? this.workspaceDir;
    if (opts?.revert && wsDir) { const rev = await this.revert(subagentId, { workspaceDir: wsDir, provRepo: opts.provRepo, projectId: opts.projectId }); return { ok: true, subagentId, cancelled, reverted: true, restoredFiles: rev.restoredFiles }; }
    return { ok: true, subagentId, cancelled };
  }

  /** Rolls back only the file snapshots & provenance spans attributed to a specific sub-agent. */
  async revert(subagentId: string, deps: { workspaceDir: string; provRepo?: ProvenanceRepository; projectId?: string }): Promise<SubAgentRevertResult> {
    const run = this.get(subagentId); if (!run) throw new Error(`Sub-agent "${subagentId}" not found.`);
    if (this.activeRuns.has(subagentId)) await this.cancel(subagentId);
    const wsDir = resolve(deps.workspaceDir), ckptId = run.checkpointId, ckptDir = join(wsDir, '.matrix', 'checkpoints', ckptId), restored = new Set<string>();
    if (existsSync(join(ckptDir, 'files.json'))) { try { for (const e of JSON.parse(readFileSync(join(ckptDir, 'files.json'), 'utf8')) as FileSnapshotEntry[]) if (e?.filePath) restored.add(e.filePath); } catch { /* ignore */ } rollbackFileSnapshots(wsDir, ckptId); }
    if (existsSync(join(ckptDir, 'manifest.json'))) { try { const m = JSON.parse(readFileSync(join(ckptDir, 'manifest.json'), 'utf8')) as { files?: Array<{ path?: string }> }; for (const f of m.files ?? []) if (f?.path) restored.add(f.path); } catch { /* ignore */ } new WorkspaceCheckpointer().rollbackToCheckpoint(wsDir, ckptId); }
    let revertedSpans = 0;
    if (deps.provRepo && deps.projectId) for (const s of deps.provRepo.listProjectSpans(deps.projectId)) if (s.conversationNodeId === subagentId && s.status === 'DIRTY') { deps.provRepo.updateSpanStatus(s.id, 'REVERTED'); revertedSpans++; }
    const restoredFiles = [...restored], stored = this.completedRuns.get(subagentId) ?? this.recentTerminal.get(subagentId);
    if (stored) { stored.reverted = true; stored.restoredFiles = restoredFiles; if (this.completedRuns.has(subagentId)) this.persist(); }
    return { ok: true, subagentId, checkpointId: ckptId, restoredFiles, revertedSpans };
  }

  /** Injects a live message into a running sub-agent or continues a completed sub-agent's chat. */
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
    const handle = this.launchRun(completed, { ...continueDeps, task: trimmed, role: completed.role, priorMessages, depth: 0, parentTarget: { mode: 'project', projectId: continueDeps.projectId, nodeId: completed.parentNodeId, provider: completed.provider, modelId: completed.modelId } }, { parentSignal: continueDeps.parentSignal, batchId: `cont-${subagentId}`, isBackground: false });
    await handle.donePromise; return { ok: true, subagentId, mode: 'continued', run: this.get(subagentId) ?? clone(completed) };
  }

  /** Aborts all currently running sub-agents. */
  abortAll(): void { for (const h of this.activeRuns.values()) h.controller.abort(Object.assign(new Error('All sub-agents aborted'), { name: 'AbortError' })); }
}
