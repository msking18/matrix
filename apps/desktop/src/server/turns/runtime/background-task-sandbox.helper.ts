/**
 * @fileoverview Sandbox classification, clean-room env construction, DLP scrubbing,
 * process-tree termination, types, and JSON persistence helpers for {@link BackgroundTaskManager}.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { classifyShellCommand, type ActualSandboxTier, type EnforcementGap, type SandboxPolicy } from '../../../../../../packages/sandbox/src/index.ts';
import { createCleanProcessEnv, DlpSecretFirewall } from '../../../../../../packages/security-vault/src/index.ts';
import { DEFAULT_APPROVED_SHELL_PREFIXES } from '../../registry/matrix-settings.helper.ts';
import type { BackgroundTaskRecord, BackgroundTaskStatus } from '../../../ipc/background-tasks-contracts.ts';

export const MAX_PERSISTED_TASKS = 60;
export const MAX_PERSISTED_TAIL_CHARS = 4000;
export const MAX_LIVE_TAIL_CHARS = 16_000;
export const MAX_RETURN_CHARS = 32_768;
export const DEFAULT_SHELL_TIMEOUT_MS = 30_000;

export const DEFAULT_BACKGROUND_SAFE_PREFIXES = [...DEFAULT_APPROVED_SHELL_PREFIXES] as const;

export const DEFAULT_TASK_DLP = new DlpSecretFirewall();

export interface RunShellCommandOptions {
  command: string; cwd: string; nodeId?: string; timeoutMs?: number; signal?: AbortSignal;
  bypassSandbox?: boolean; dlpFirewall?: DlpSecretFirewall; approvedPrefixes?: readonly string[];
  env?: Record<string, string>; sandboxMode?: 'TIER1_KERNEL' | 'TIER2_CONTAINER';
  sandboxPolicy?: SandboxPolicy; allowDegradedHost?: boolean; containerImage?: string;
}

export interface RunShellCommandResult {
  taskId: string; ok: boolean; stdout: string; stderr: string; output: string; exitCode: number | null;
  timedOut?: boolean; aborted?: boolean; blockedReason?: string; verdict?: 'BLOCK' | 'REQUIRE_APPROVAL';
  actualTier?: ActualSandboxTier; enforcementGaps?: EnforcementGap[];
}

export interface StartBackgroundCommandOptions {
  command: string; cwd: string; nodeId?: string; bypassSandbox?: boolean;
  dlpFirewall?: DlpSecretFirewall; approvedPrefixes?: readonly string[]; env?: Record<string, string>;
  sandboxMode?: 'TIER1_KERNEL' | 'TIER2_CONTAINER';
  sandboxPolicy?: SandboxPolicy; allowDegradedHost?: boolean; containerImage?: string;
}

export interface StartBackgroundCommandResult {
  ok: boolean; taskId?: string; status?: BackgroundTaskStatus; command?: string; cwd?: string;
  blockedReason?: string; verdict?: 'BLOCK' | 'REQUIRE_APPROVAL';
  actualTier?: ActualSandboxTier; enforcementGaps?: EnforcementGap[];
}

export interface BackgroundTaskOutputResult {
  id: string; status: BackgroundTaskStatus; command: string; cwd: string; pid?: number | null; exitCode: number | null;
  startedAt: string; endedAt?: string; completedAt?: string; stdout: string; stderr: string;
}

export type ShellGateResult =
  | { allowed: true }
  | { allowed: false; verdict: 'BLOCK' | 'REQUIRE_APPROVAL'; blockedReason: string };

const DEGRADED_READ_ONLY_PREFIX_RE = /^(?:git\s+(?:status|diff|log|branch|show|rev-parse)\b|ls\b|dir\b|pwd\b|echo\b|whoami\b|cat\b|type\b|head\b|tail\b|rg\b|grep\b|find\b|wc\b|node\s+(?:-v|--version)\b|npm\s+(?:-v|--version)\b|pnpm\s+(?:-v|--version)\b)/i;

/** Classifies a shell command fail-closed using `@matrix/sandbox` AST rules and degraded-mode tightening. */
export function evaluateShellGate(
  command: string,
  opts?: { bypassSandbox?: boolean; approvedPrefixes?: readonly string[]; actualTier?: ActualSandboxTier },
): ShellGateResult {
  const prefixes = opts?.approvedPrefixes?.length ? opts.approvedPrefixes : DEFAULT_BACKGROUND_SAFE_PREFIXES;
  const cls = classifyShellCommand(command, prefixes);
  if (cls.decision === 'BLOCK') return { allowed: false, verdict: 'BLOCK', blockedReason: cls.reason };
  if (cls.decision === 'REQUIRE_ELEVATION' && !opts?.bypassSandbox) {
    return { allowed: false, verdict: 'REQUIRE_APPROVAL', blockedReason: cls.reason };
  }
  const isDegraded = opts?.actualTier === 'HOST_DEGRADED' || opts?.actualTier === 'HOST_CLEAN_ENV_AST';
  if (isDegraded && !opts?.bypassSandbox && !DEGRADED_READ_ONLY_PREFIX_RE.test(command.trim())) {
    return {
      allowed: false,
      verdict: 'REQUIRE_APPROVAL',
      blockedReason: 'Host Degraded Mode (no OS sandbox): non-read-only command requires explicit human approval.',
    };
  }
  return { allowed: true };
}

/** Builds a clean-room child environment stripping host API keys and secrets. */
export function buildSanitizedTaskEnv(extraEnv?: Record<string, string>): Record<string, string> {
  return createCleanProcessEnv(extraEnv ? { ...process.env, ...extraEnv } : process.env);
}

/** Appends `chunk` to `prev`, retaining only the trailing `limit` characters. */
export function appendTail(prev: string, chunk: string, limit: number): string {
  const combined = prev + chunk;
  return combined.length > limit ? combined.slice(combined.length - limit) : combined;
}

/** Returns at most the trailing `limit` characters of `text`. */
export function sliceTail(text: string, limit: number): string {
  if (limit <= 0) return '';
  return text.length > limit ? text.slice(text.length - limit) : text;
}

/** Scrubs text through the provided DLP firewall or the shared default instance. */
export function scrubTaskText(text: string, dlp?: DlpSecretFirewall): string {
  return text ? (dlp ?? DEFAULT_TASK_DLP).scrub(text).sanitizedText : '';
}

/** Scrubs `stdout`, `stderr`, and combined `output` through the DLP firewall. */
export function combineAndScrubOutput(
  stdout: string,
  stderr: string,
  dlp?: DlpSecretFirewall,
): { stdout: string; stderr: string; output: string } {
  const cleanStdout = scrubTaskText(stdout, dlp);
  const cleanStderr = scrubTaskText(stderr, dlp);
  const combined = cleanStdout && cleanStderr ? `${cleanStdout}\n${cleanStderr}` : (cleanStdout || cleanStderr);
  return { stdout: cleanStdout, stderr: cleanStderr, output: scrubTaskText(combined, dlp) };
}

/** Terminates a spawned shell process and its child tree cleanly across Windows and POSIX. */
export function terminateChildProcess(proc: ChildProcess, sync = false): void {
  proc.stdout?.destroy();
  proc.stderr?.destroy();
  if (process.platform === 'win32' && typeof proc.pid === 'number') {
    try {
      const args = ['/pid', String(proc.pid), '/T', '/F'];
      if (sync) {
        spawnSync('taskkill', args, { stdio: 'ignore', windowsHide: true });
      } else {
        const killer = spawn('taskkill', args, { stdio: 'ignore', windowsHide: true });
        killer.unref?.();
        setTimeout(() => { try { if (!killer.killed) killer.kill('SIGKILL'); } catch { /* ignore */ } }, 1500).unref?.();
      }
    } catch { /* fallback below */ }
    if (sync) {
      try { if (!proc.killed) proc.kill('SIGKILL'); } catch { /* ignore */ }
    } else {
      setTimeout(() => { try { if (!proc.killed) proc.kill('SIGKILL'); } catch { /* ignore */ } }, 150).unref?.();
    }
    return;
  }
  let signaledGroup = false;
  if (typeof proc.pid === 'number') {
    try { process.kill(-proc.pid, sync ? 'SIGKILL' : 'SIGTERM'); signaledGroup = true; } catch { /* not a group leader */ }
  }
  if (!signaledGroup) { try { proc.kill(sync ? 'SIGKILL' : 'SIGTERM'); } catch { /* ignore */ } }
  if (!sync) {
    setTimeout(() => {
      try {
        if (signaledGroup && typeof proc.pid === 'number') process.kill(-proc.pid, 'SIGKILL');
        else if (!proc.killed) proc.kill('SIGKILL');
      } catch { /* ignore */ }
    }, 1500).unref?.();
  }
}

/** Loads persisted background task records from disk, marking stale running tasks as failed. */
export function loadPersistedTasks(storeFilePath: string, activeIds: ReadonlySet<string>): BackgroundTaskRecord[] {
  if (!storeFilePath || !existsSync(storeFilePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(storeFilePath, 'utf8')) as { tasks?: BackgroundTaskRecord[] };
    const now = new Date().toISOString();
    const out: BackgroundTaskRecord[] = [];
    for (const raw of (parsed.tasks ?? []).slice(0, MAX_PERSISTED_TASKS)) {
      if (!raw?.id) continue;
      const rec: BackgroundTaskRecord = { ...raw };
      if (rec.status === 'running' && !activeIds.has(rec.id)) {
        rec.status = 'failed';
        rec.endedAt = rec.endedAt ?? now;
      }
      out.push(rec);
    }
    return out;
  } catch { return []; }
}

/** Persists newest task records to disk with bounded tail sizes. */
export function persistTaskRecords(storeFilePath: string, tasks: Iterable<BackgroundTaskRecord>): void {
  if (!storeFilePath) return;
  try {
    mkdirSync(dirname(storeFilePath), { recursive: true });
    const ordered = [...tasks]
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, MAX_PERSISTED_TASKS)
      .map((t) => ({
        ...t,
        ...(t.stdoutTail !== undefined ? { stdoutTail: sliceTail(t.stdoutTail, MAX_PERSISTED_TAIL_CHARS) } : {}),
        ...(t.stderrTail !== undefined ? { stderrTail: sliceTail(t.stderrTail, MAX_PERSISTED_TAIL_CHARS) } : {}),
      }));
    writeFileSync(storeFilePath, JSON.stringify({ tasks: ordered }, null, 2), 'utf8');
  } catch { /* best-effort */ }
}
