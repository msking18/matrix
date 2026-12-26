/**
 * @fileoverview Zero-native-addon interactive Workspace Console service (`child_process.spawn`
 * with persistent `cwd`, command history, DLP-scrubbed streaming stdout/stderr, stdin,
 * Ctrl+C interrupt, and background-task handoff).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import type { DlpSecretFirewall } from '../../../../../packages/security-vault/src/index.ts';
import type { BackgroundTaskManager } from '../turns/runtime/background-task-manager.ts';
import { buildSanitizedTaskEnv, terminateChildProcess } from '../turns/runtime/background-task-sandbox.helper.ts';

export interface WorkspaceConsoleChunk {
  stream: 'stdout' | 'stderr' | 'system';
  text: string;
}

export interface WorkspaceConsoleState {
  workspaceDir: string;
  cwd: string;
  running: boolean;
  activeCommand: string | null;
  pid: number | null;
  history: string[];
  chunks: WorkspaceConsoleChunk[];
}

const MAX_HISTORY = 200;
const MAX_CHUNKS = 400;
const MAX_TOTAL_CHARS = 128_000;

function stripAnsi(s: string): string {
  // Strip common CSI/OSC terminal color codes cleanly for plain monospace rendering.
  return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
}

/** Manages an interactive per-workspace console session without native PTY dependencies. */
export class WorkspaceConsoleService {
  private workspaceDir = '';
  private cwd = '';
  private dlp?: DlpSecretFirewall;
  private bgManager?: BackgroundTaskManager;
  private history: string[] = [];
  private chunks: WorkspaceConsoleChunk[] = [];
  private totalChars = 0;
  private active: { proc: ChildProcess; command: string; pid: number | null; startedAt: string; interrupted: boolean } | null = null;

  /** Configures the console root directory and resets `cwd` to `dir`. */
  setWorkspaceDir(dir: string, deps?: { dlpFirewall?: DlpSecretFirewall; backgroundTaskManager?: BackgroundTaskManager }): void {
    const next = dir?.trim() ? resolve(dir) : '';
    if (next !== this.workspaceDir) {
      this.interrupt();
      this.workspaceDir = next;
      this.cwd = next || process.cwd();
      this.chunks = [];
      this.totalChars = 0;
    }
    if (deps?.dlpFirewall) this.dlp = deps.dlpFirewall;
    if (deps?.backgroundTaskManager) this.bgManager = deps.backgroundTaskManager;
  }

  private pushChunk(stream: WorkspaceConsoleChunk['stream'], raw: string): void {
    if (!raw) return;
    const cleaned = stripAnsi(raw);
    const scrubbed = this.dlp ? this.dlp.scrub(cleaned).sanitizedText : cleaned;
    const prev = this.chunks[this.chunks.length - 1];
    if (prev && prev.stream === stream && prev.text.length + scrubbed.length <= 8000) {
      prev.text += scrubbed;
      this.totalChars += scrubbed.length;
    } else {
      this.chunks.push({ stream, text: scrubbed });
      this.totalChars += scrubbed.length;
    }
    while (this.chunks.length > MAX_CHUNKS || this.totalChars > MAX_TOTAL_CHARS) {
      const removed = this.chunks.shift();
      if (!removed) break;
      this.totalChars -= removed.text.length;
    }
  }

  private recordHistory(cmd: string): void {
    if (!cmd) return;
    if (this.history[this.history.length - 1] !== cmd) {
      this.history.push(cmd);
      if (this.history.length > MAX_HISTORY) this.history.shift();
    }
  }

  /** Returns the current console snapshot (`cwd`, running state, history, and output buffer). */
  getState(): WorkspaceConsoleState {
    return {
      workspaceDir: this.workspaceDir,
      cwd: this.cwd || this.workspaceDir || process.cwd(),
      running: Boolean(this.active),
      activeCommand: this.active?.command ?? null,
      pid: this.active?.pid ?? null,
      history: [...this.history],
      chunks: this.chunks.map((c) => ({ ...c })),
    };
  }

  private tryHandleCd(command: string): boolean {
    const trimmed = command.trim();
    if (!/^cd(?:\s|$)/i.test(trimmed)) return false;
    // Let compound commands (cd dir && cmd) run in the shell so chained steps work normally.
    if (/[;&|]/.test(trimmed)) return false;
    let arg = trimmed.slice(2).trim();
    if (process.platform === 'win32' && /^\/d\s+/i.test(arg)) arg = arg.slice(2).trim();
    arg = arg.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
    const target = !arg || arg === '~'
      ? (this.workspaceDir || homedir())
      : resolve(this.cwd || this.workspaceDir || process.cwd(), arg);
    if (!existsSync(target) || !statSync(target).isDirectory()) {
      this.pushChunk('stderr', `cd: directory not found: ${target}\n`);
      return true;
    }
    this.cwd = target;
    this.pushChunk('system', `[cwd] ${this.cwd}\n`);
    return true;
  }

  /** Executes a command in the persistent `cwd`, handles built-in `cd`, or hands off to background tasks. */
  exec(rawCommand: string, opts?: { background?: boolean }): WorkspaceConsoleState & { taskId?: string; ok: boolean } {
    const command = String(rawCommand ?? '').trim();
    if (!command) return { ...this.getState(), ok: true };
    const effectiveCwd = this.cwd || this.workspaceDir || process.cwd();
    this.cwd = effectiveCwd;
    this.recordHistory(command);
    this.pushChunk('system', `$ ${command}\n`);

    if (this.tryHandleCd(command)) {
      return { ...this.getState(), ok: true };
    }

    if (opts?.background) {
      if (!this.bgManager) {
        this.pushChunk('stderr', 'Background task manager is unavailable.\n');
        return { ...this.getState(), ok: false };
      }
      const res = this.bgManager.startBackgroundCommand({
        command,
        cwd: effectiveCwd,
        bypassSandbox: true,
        dlpFirewall: this.dlp,
      });
      if (!res.ok) {
        this.pushChunk('stderr', `${res.blockedReason || 'Failed to start background command'}\n`);
        return { ...this.getState(), ok: false };
      }
      this.pushChunk('system', `[background] started ${res.taskId}\n`);
      return { ...this.getState(), ok: true, taskId: res.taskId };
    }

    if (this.active) {
      this.pushChunk('stderr', 'A command is already running. Press Ctrl+C or click Stop first.\n');
      return { ...this.getState(), ok: false };
    }

    const proc = spawn(command, {
      cwd: effectiveCwd,
      shell: true,
      env: { ...process.env, ...buildSanitizedTaskEnv() },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const entry = { proc, command, pid: typeof proc.pid === 'number' ? proc.pid : null, startedAt: new Date().toISOString(), interrupted: false };
    this.active = entry;

    proc.stdout?.on('data', (buf: Buffer) => { this.pushChunk('stdout', buf.toString('utf8')); });
    proc.stderr?.on('data', (buf: Buffer) => { this.pushChunk('stderr', buf.toString('utf8')); });
    const finalize = (code: number | null, errMsg?: string) => {
      if (this.active !== entry) return;
      this.active = null;
      if (errMsg) this.pushChunk('stderr', `${errMsg}\n`);
      if (entry.interrupted) this.pushChunk('system', '^C (interrupted)\n');
      else this.pushChunk('system', `[exit ${code ?? -1}]\n`);
    };
    proc.once('error', (err) => finalize(null, err.message));
    proc.once('close', (code) => finalize(code));
    return { ...this.getState(), ok: true };
  }

  /** Sends a line of interactive stdin to the active foreground process. */
  writeStdin(input: string): { ok: boolean } {
    if (!this.active?.proc.stdin || this.active.proc.stdin.destroyed) return { ok: false };
    const line = `${String(input ?? '')}\n`;
    this.pushChunk('system', `> ${String(input ?? '')}\n`);
    this.active.proc.stdin.write(line);
    return { ok: true };
  }

  /** Terminates the active foreground process (Ctrl+C). */
  interrupt(): { ok: boolean; interrupted: boolean } {
    if (!this.active) return { ok: true, interrupted: false };
    this.active.interrupted = true;
    terminateChildProcess(this.active.proc, false);
    return { ok: true, interrupted: true };
  }

  /** Clears buffered console output chunks (keeps `cwd` and `history`). */
  clear(): WorkspaceConsoleState {
    this.chunks = [];
    this.totalChars = 0;
    return this.getState();
  }

  /** Disposes any active foreground process synchronously on workspace close. */
  dispose(): void {
    if (!this.active) return;
    terminateChildProcess(this.active.proc, true);
    this.active = null;
  }
}
