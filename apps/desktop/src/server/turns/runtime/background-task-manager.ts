/**
 * @fileoverview Async sandboxed background task manager for shell commands and sub-agent runs,
 * with AST command gating, clean-room env, DLP scrubbing, timeouts, AbortSignal, and JSON persistence.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve, sep } from 'node:path';
import { resolveSandboxSpawnSpec } from '../../../../../../packages/sandbox/src/index.ts';
import type { BackgroundTaskFilter, BackgroundTaskRecord, BackgroundTaskStatus } from '../../../ipc/background-tasks-contracts.ts';
import {
  appendTail, buildSanitizedTaskEnv, combineAndScrubOutput, DEFAULT_SHELL_TIMEOUT_MS,
  evaluateShellGate, loadPersistedTasks, MAX_LIVE_TAIL_CHARS, MAX_RETURN_CHARS,
  persistTaskRecords, scrubTaskText, sliceTail, terminateChildProcess,
  type BackgroundTaskOutputResult, type RunShellCommandOptions, type RunShellCommandResult,
  type StartBackgroundCommandOptions, type StartBackgroundCommandResult,
} from './background-task-sandbox.helper.ts';

export type {
  BackgroundTaskOutputResult, RunShellCommandOptions, RunShellCommandResult,
  StartBackgroundCommandOptions, StartBackgroundCommandResult,
};

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
// DEV_COMPAT(MX-141): drop legacy imp- prefix check before v1.0.0 release
const isQuickChatNodeId = (id?: string): boolean => Boolean(id && (id.startsWith('qc-') || id.startsWith('imp-')));

/** Tracks running and historical background shell commands and sub-agent tasks. */
export class BackgroundTaskManager {
  private storeFilePath = '';
  private globalStorePath = '';
  private readonly tasks = new Map<string, BackgroundTaskRecord>();
  private readonly globalTasks = new Map<string, BackgroundTaskRecord>();
  private readonly children = new Map<string, { proc: ChildProcess; markKilled: (sync?: boolean) => void }>();
  private readonly listeners = new Set<(tasks: BackgroundTaskRecord[]) => void>();
  private isGlobalTask(rec: Pick<BackgroundTaskRecord, 'nodeId'>): boolean { return isQuickChatNodeId(rec.nodeId) || (!this.storeFilePath && Boolean(this.globalStorePath)); }
  private allRecords(): BackgroundTaskRecord[] { const m = new Map(this.tasks); for (const [id, r] of this.globalTasks) if (!m.has(id)) m.set(id, r); return [...m.values()]; }
  private getRecord(taskId: string): BackgroundTaskRecord | undefined { return this.tasks.get(taskId) ?? this.globalTasks.get(taskId); }

  /** Subscribes to background task list changes. */
  onChange(listener: (tasks: BackgroundTaskRecord[]) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emitChange(): void {
    if (this.listeners.size === 0) return;
    const snap = this.list();
    for (const fn of this.listeners) { try { fn(snap); } catch { /* ignore */ } }
  }

  /** Sets the JSON persistence path, loads prior history, and reconciles stale running entries. */
  setStorePath(filePath: string): void {
    this.storeFilePath = filePath?.trim() ? resolve(filePath) : '';
    this.tasks.clear();
    if (!this.storeFilePath) return;
    const loaded = loadPersistedTasks(this.storeFilePath, new Set(this.children.keys()));
    for (const rec of loaded) this.tasks.set(rec.id, rec);
    if (loaded.length > 0) this.persist();
  }

  /** Sets the global JSON persistence path for Quick Chat (`qc-*` / legacy `imp-*`) tasks and loads prior history. */
  setGlobalStorePath(filePath: string): void {
    this.globalStorePath = filePath?.trim() ? resolve(filePath) : '';
    this.globalTasks.clear();
    if (!this.globalStorePath) return;
    const loaded = loadPersistedTasks(this.globalStorePath, new Set(this.children.keys()));
    for (const rec of loaded) this.globalTasks.set(rec.id, rec);
    if (loaded.length > 0) persistTaskRecords(this.globalStorePath, this.globalTasks.values());
  }

  private persist(): void {
    if (this.storeFilePath) persistTaskRecords(this.storeFilePath, [...this.tasks.values()].filter((t) => !isQuickChatNodeId(t.nodeId)));
    if (this.globalStorePath) persistTaskRecords(this.globalStorePath, this.globalTasks.values());
  }

  private createShellRecord(taskId: string, opts: { command: string; cwd: string; nodeId?: string; isBackground?: boolean }): BackgroundTaskRecord {
    const rec: BackgroundTaskRecord = {
      id: taskId, kind: 'shell', command: opts.command, title: opts.command.trim().slice(0, 80) || 'shell',
      cwd: resolve(opts.cwd), status: 'running', startedAt: new Date().toISOString(), stdoutTail: '', stderrTail: '',
      ...(opts.nodeId ? { nodeId: opts.nodeId } : {}),
      ...(opts.isBackground ? { isBackground: true } : {}),
    };
    if (this.isGlobalTask(rec)) this.globalTasks.set(taskId, rec); else this.tasks.set(taskId, rec);
    this.persist(); this.emitChange();
    return rec;
  }

  /** Executes a sandboxed shell command asynchronously with clean-room env, DLP scrubbing, timeout, and AbortSignal. */
  runShellCommand(opts: RunShellCommandOptions): Promise<RunShellCommandResult> {
    const taskId = `task-${randomUUID().slice(0, 12)}`;
    const gate = evaluateShellGate(opts.command, opts);
    if (!gate.allowed) {
      return Promise.resolve({ taskId, ok: false, exitCode: 126, stdout: '', stderr: '', output: '', blockedReason: gate.blockedReason, verdict: gate.verdict });
    }
    if (opts.signal?.aborted) {
      return Promise.resolve({ taskId, ok: false, aborted: true, exitCode: null, stdout: '', stderr: '', output: '' });
    }
    const timeoutMs = opts.timeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS;
    const resolvedCwd = resolve(opts.cwd);
    const requireTier2 = opts.sandboxMode === 'TIER2_CONTAINER';
    const spec = resolveSandboxSpawnSpec({
      command: opts.command,
      cwd: resolvedCwd,
      requestedMode: opts.sandboxMode,
      allowNetwork: Boolean(opts.bypassSandbox),
      policy: opts.sandboxPolicy,
      failClosed: requireTier2,
      allowDegradedHost: opts.allowDegradedHost ?? !requireTier2,
      containerImage: opts.containerImage,
      sessionKey: resolvedCwd,
    });
    if (spec.blocked || spec.actualTier === 'FAIL_CLOSED') {
      return Promise.resolve({
        taskId, ok: false, exitCode: 126, stdout: '', stderr: '', output: '',
        blockedReason: spec.fallbackReason ?? 'Sandbox fail-closed: no isolation backend available.',
        verdict: 'BLOCK', actualTier: 'FAIL_CLOSED', enforcementGaps: spec.enforcementGaps,
      });
    }
    const tierGate = evaluateShellGate(opts.command, { ...opts, actualTier: spec.actualTier });
    if (!tierGate.allowed) {
      return Promise.resolve({
        taskId, ok: false, exitCode: 126, stdout: '', stderr: '', output: '',
        blockedReason: tierGate.blockedReason, verdict: tierGate.verdict,
        actualTier: spec.actualTier, enforcementGaps: spec.enforcementGaps,
      });
    }
    const rec = this.createShellRecord(taskId, opts);

    return new Promise((resolveRun) => {
      let stdout = '', stderr = '', timedOut = false, aborted = false, killed = false, settled = false;
      const proc = spawn(spec.file, spec.args, { cwd: rec.cwd, shell: spec.shell, env: buildSanitizedTaskEnv(opts.env), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      if (typeof proc.pid === 'number') rec.pid = proc.pid;

      const terminate = (asKilled: boolean, sync = false): void => {
        if (asKilled) killed = true;
        terminateChildProcess(proc, sync);
        if (sync) finish(null);
        else setTimeout(() => finish(null), 200).unref?.();
      };
      this.children.set(taskId, { proc, markKilled: (sync = false) => terminate(true, sync) });
      const onAbort = (): void => { aborted = true; terminate(true); };
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      const timer = timeoutMs > 0 ? setTimeout(() => { timedOut = true; terminate(false); }, timeoutMs) : null;
      timer?.unref?.();

      proc.stdout?.on('data', (buf: Buffer) => { const s = buf.toString('utf8'); stdout = appendTail(stdout, s, MAX_RETURN_CHARS); rec.stdoutTail = scrubTaskText(appendTail(rec.stdoutTail ?? '', s, MAX_LIVE_TAIL_CHARS), opts.dlpFirewall); });
      proc.stderr?.on('data', (buf: Buffer) => { const s = buf.toString('utf8'); stderr = appendTail(stderr, s, MAX_RETURN_CHARS); rec.stderrTail = scrubTaskText(appendTail(rec.stderrTail ?? '', s, MAX_LIVE_TAIL_CHARS), opts.dlpFirewall); });

      const finish = (exitCode: number | null, errMsg?: string): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        this.children.delete(taskId);
        if (errMsg) stderr = appendTail(stderr, errMsg, MAX_RETURN_CHARS);
        const scrubbed = combineAndScrubOutput(stdout, stderr, opts.dlpFirewall);
        rec.stdoutTail = sliceTail(scrubbed.stdout, MAX_LIVE_TAIL_CHARS);
        rec.stderrTail = sliceTail(scrubbed.stderr, MAX_LIVE_TAIL_CHARS);
        rec.exitCode = exitCode; rec.endedAt = new Date().toISOString();
        const ok = exitCode === 0 && !timedOut && !aborted && !killed;
        rec.status = (killed || aborted) ? 'killed' : (ok ? 'completed' : 'failed');
        this.persist(); this.emitChange();
        resolveRun({ taskId, ok, stdout: scrubbed.stdout, stderr: scrubbed.stderr, output: scrubbed.output, exitCode, actualTier: spec.actualTier, enforcementGaps: spec.enforcementGaps, ...(timedOut ? { timedOut: true } : {}), ...(aborted ? { aborted: true } : {}) });
      };
      proc.once('error', (err) => finish(null, err.message));
      proc.once('close', (code) => finish(code));
    });
  }

  /** Starts a non-blocking sandboxed background shell process and returns immediately with its task ID. */
  startBackgroundCommand(opts: StartBackgroundCommandOptions): StartBackgroundCommandResult {
    const gate = evaluateShellGate(opts.command, opts);
    if (!gate.allowed) return { ok: false, blockedReason: gate.blockedReason, verdict: gate.verdict };
    const resolvedCwd = resolve(opts.cwd);
    const requireTier2 = opts.sandboxMode === 'TIER2_CONTAINER';
    const spec = resolveSandboxSpawnSpec({
      command: opts.command,
      cwd: resolvedCwd,
      requestedMode: opts.sandboxMode,
      allowNetwork: Boolean(opts.bypassSandbox),
      policy: opts.sandboxPolicy,
      failClosed: requireTier2,
      allowDegradedHost: opts.allowDegradedHost ?? !requireTier2,
      containerImage: opts.containerImage,
      sessionKey: resolvedCwd,
    });
    if (spec.blocked || spec.actualTier === 'FAIL_CLOSED') {
      return {
        ok: false, verdict: 'BLOCK', actualTier: 'FAIL_CLOSED', enforcementGaps: spec.enforcementGaps,
        blockedReason: spec.fallbackReason ?? 'Sandbox fail-closed: no isolation backend available.',
      };
    }
    const tierGate = evaluateShellGate(opts.command, { ...opts, actualTier: spec.actualTier });
    if (!tierGate.allowed) {
      return { ok: false, blockedReason: tierGate.blockedReason, verdict: tierGate.verdict, actualTier: spec.actualTier, enforcementGaps: spec.enforcementGaps };
    }
    const taskId = `task-${randomUUID().slice(0, 12)}`;
    const rec = this.createShellRecord(taskId, { ...opts, isBackground: true });
    let killed = false, settled = false;
    const proc = spawn(spec.file, spec.args, { cwd: rec.cwd, shell: spec.shell, env: buildSanitizedTaskEnv(opts.env), stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true });
    proc.unref?.();
    if (typeof proc.pid === 'number') rec.pid = proc.pid;
    this.children.set(taskId, {
      proc,
      markKilled: (sync = false) => {
        killed = true;
        terminateChildProcess(proc, sync);
        if (sync) finalize(null);
        else setTimeout(() => finalize(null), 200).unref?.();
      },
    });

    proc.stdout?.on('data', (buf: Buffer) => { rec.stdoutTail = scrubTaskText(appendTail(rec.stdoutTail ?? '', buf.toString('utf8'), MAX_LIVE_TAIL_CHARS), opts.dlpFirewall); });
    proc.stderr?.on('data', (buf: Buffer) => { rec.stderrTail = scrubTaskText(appendTail(rec.stderrTail ?? '', buf.toString('utf8'), MAX_LIVE_TAIL_CHARS), opts.dlpFirewall); });
    const finalize = (exitCode: number | null, errMsg?: string): void => {
      if (settled) return;
      settled = true;
      this.children.delete(taskId);
      if (errMsg) rec.stderrTail = scrubTaskText(appendTail(rec.stderrTail ?? '', errMsg, MAX_LIVE_TAIL_CHARS), opts.dlpFirewall);
      rec.exitCode = exitCode; rec.endedAt = new Date().toISOString();
      rec.status = killed ? 'killed' : (exitCode === 0 ? 'completed' : 'failed');
      this.persist(); this.emitChange();
    };
    proc.once('error', (err) => finalize(null, err.message));
    proc.once('close', (code) => finalize(code));
    return { ok: true, taskId, status: 'running', command: opts.command, cwd: rec.cwd, actualTier: spec.actualTier, enforcementGaps: spec.enforcementGaps };
  }

  /** Returns task metadata and bounded trailing `stdout`/`stderr` output for `taskId`. */
  getTaskOutput(taskId: string, tailChars = 4000): BackgroundTaskOutputResult | null {
    const rec = this.getRecord(taskId);
    if (!rec) return null;
    return {
      id: rec.id, status: rec.status, command: rec.command, cwd: rec.cwd, pid: rec.pid ?? null, exitCode: rec.exitCode ?? null,
      startedAt: rec.startedAt, ...(rec.endedAt ? { endedAt: rec.endedAt, completedAt: rec.endedAt } : {}),
      stdout: sliceTail(rec.stdoutTail ?? '', tailChars), stderr: sliceTail(rec.stderrTail ?? '', tailChars),
    };
  }

  /** Records an externally managed (e.g. sub-agent) task entry in history. */
  recordCompletedTask(entry: Omit<BackgroundTaskRecord, 'id'> & { id?: string }): BackgroundTaskRecord {
    const rec: BackgroundTaskRecord = { ...clone(entry), id: entry.id?.trim() || `task-${randomUUID().slice(0, 12)}` };
    if (this.isGlobalTask(rec)) this.globalTasks.set(rec.id, rec); else this.tasks.set(rec.id, rec);
    this.persist(); this.emitChange();
    return clone(rec);
  }

  /** Lists tracked tasks newest-first, optionally filtered by status, kind, or nodeId. */
  list(filter?: BackgroundTaskFilter): BackgroundTaskRecord[] {
    return this.allRecords()
      .filter((t) => (!filter?.status || t.status === filter.status) && (!filter?.kind || t.kind === filter.kind) && (!filter?.nodeId || t.nodeId === filter.nodeId))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt)).map(clone);
  }

  /** Fetches a single tracked task by ID. */
  get(taskId: string): BackgroundTaskRecord | null { const t = this.getRecord(taskId); return t ? clone(t) : null; }

  /** Terminates a running background task by ID. */
  kill(taskId: string): boolean { const active = this.children.get(taskId); if (!active) return false; active.markKilled(); return true; }

  /** Removes terminal tasks (all non-running, or those matching `status`). */
  clear(status?: BackgroundTaskStatus): number {
    let cleared = 0;
    for (const store of [this.tasks, this.globalTasks]) {
      for (const [id, rec] of store) {
        if (rec.status === 'running' || (status && rec.status !== status)) continue;
        store.delete(id); cleared++;
      }
    }
    if (cleared > 0) { this.persist(); this.emitChange(); }
    return cleared;
  }

  /** Terminates all currently running background shell tasks for `nodeId`. */
  killForNode(nodeId: string): number {
    let count = 0;
    for (const task of this.allRecords()) {
      if (task.nodeId === nodeId && task.status === 'running' && this.kill(task.id)) count++;
    }
    return count;
  }

  /** Terminates all currently running background shell tasks. */
  killAll(sync = false): number { let count = 0; for (const a of this.children.values()) { a.markKilled(sync); count++; } return count; }
}

/** Terminates running background tasks in `mgr` whose `cwd` is inside `dirPath`. */
export function stopScopedProcessesForPath(mgr: Pick<BackgroundTaskManager, 'list' | 'kill'>, dirPath: string): number {
  const norm = (p: string): string => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  const target = norm(dirPath);
  let count = 0;
  for (const task of mgr.list({ status: 'running' })) {
    const taskCwd = norm(task.cwd);
    if ((taskCwd === target || taskCwd.startsWith(`${target}${sep}`)) && mgr.kill(task.id)) count++;
  }
  return count;
}
