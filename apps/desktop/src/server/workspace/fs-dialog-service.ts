/**
 * @fileoverview Native OS folder picker dialog service (PowerShell/AppleScript/Zenity)
 * and safe filesystem directory browser/creator for Launchpad project selection (ADR D14).
 */
import { spawn, type SpawnOptions } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type {
  CreateDirInput, CreateDirResult, DirEntryView, ListDirInput, ListDirResult, PickFolderInput, PickFolderResult,
} from '../../ipc/harness-contracts.ts';

/** Minimal spawned child-process contract used for test injection. */
export interface SpawnedProcessLike {
  stdout?: NodeJS.ReadableStream | null;
  stderr?: NodeJS.ReadableStream | null;
  on(event: 'close', listener: (code: number | null) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  kill?(signal?: NodeJS.Signals | number): boolean;
}
/** Process spawn signature compatible with `node:child_process.spawn`. */
export type SpawnFn = (command: string, args: readonly string[], options?: SpawnOptions) => SpawnedProcessLike;
/** Configuration options for {@link FsDialogService}. */
export interface FsDialogServiceOptions { spawnFn?: SpawnFn; platform?: NodeJS.Platform; timeoutMs?: number; }
interface ExecResult { code: number | null; stdout: string; stderr: string; error?: Error; timedOut?: boolean; }

const DEFAULT_TIMEOUT_MS = 45_000;
const psQuote = (v: string): string => v.replace(/\0/g, '').replace(/[\r\n]+/g, ' ').replace(/'/g, "''");
const appleQuote = (v: string): string => v.replace(/\0/g, '').replace(/[\r\n]+/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
const fallback = (reason: string): PickFolderResult => ({ cancelled: false, path: null, fallbackRequired: true, reason });
const failReason = (r: ExecResult, cmd: string): string =>
  r.error?.message || r.stderr.trim() || (r.timedOut ? 'Folder dialog timed out' : `${cmd} exited with code ${r.code}`);

function buildWin32Script(title: string, defaultPath?: string): string {
  const initSelected = defaultPath ? `$dialog.SelectedPath = '${psQuote(defaultPath)}'` : '';
  return [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$owner = New-Object System.Windows.Forms.Form; $owner.TopMost = $true; $owner.ShowInTaskbar = $false; $owner.WindowState = \'Minimized\'',
    `$dialog = New-Object System.Windows.Forms.FolderBrowserDialog; $dialog.Description = '${psQuote(title)}'; $dialog.ShowNewFolderButton = $true`,
    ...(initSelected ? [initSelected] : []),
    "try { if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK -and $dialog.SelectedPath) { Write-Output ('SELECTED:' + $dialog.SelectedPath) } else { Write-Output 'CANCELLED' } } finally { $dialog.Dispose(); $owner.Dispose() }",
  ].join('; ');
}

/** Provides native OS folder selection and safe workspace directory browsing/creation. */
export class FsDialogService {
  private readonly spawnFn: SpawnFn;
  private readonly platform: NodeJS.Platform;
  private readonly timeoutMs: number;

  constructor(options: FsDialogServiceOptions = {}) {
    this.spawnFn = options.spawnFn ?? ((cmd, args, opts) => spawn(cmd, [...args], opts ?? {}));
    this.platform = options.platform ?? process.platform;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** Opens the native OS folder dialog; triggers UI fallback instead of throwing on failure/timeout. */
  async pickFolder(input?: PickFolderInput): Promise<PickFolderResult> {
    if (input?.defaultPath?.includes('\0') || input?.title?.includes('\0')) return fallback('Invalid null byte in folder picker input');
    const title = input?.title?.trim() || 'Select Project Folder';
    const rawDefault = input?.defaultPath?.trim();
    const validDefault = rawDefault && existsSync(resolve(rawDefault)) ? resolve(rawDefault) : undefined;

    if (this.platform === 'win32') {
      const res = await this.execDialog('powershell.exe', ['-NoProfile', '-STA', '-NonInteractive', '-Command', buildWin32Script(title, validDefault)]);
      if (res.error || res.timedOut || res.code !== 0) return fallback(failReason(res, 'PowerShell'));
      const lines = res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const selected = lines.find((l) => l.startsWith('SELECTED:'));
      if (selected) { const picked = selected.slice(9).trim(); return picked ? { cancelled: false, path: picked } : fallback('Empty selected path'); }
      return lines.includes('CANCELLED') ? { cancelled: true, path: null } : fallback('Unexpected output from folder picker');
    }

    if (this.platform === 'darwin') {
      const loc = validDefault ? ` default location POSIX file "${appleQuote(validDefault)}"` : '';
      const res = await this.execDialog('osascript', ['-e', `POSIX path of (choose folder with prompt "${appleQuote(title)}"${loc})`]);
      if (res.error || res.timedOut || res.code !== 0) return fallback(failReason(res, 'osascript'));
      const picked = res.stdout.trim().replace(/\/+$/, '') || '/';
      return res.stdout.trim() ? { cancelled: false, path: picked } : fallback('Empty selected path');
    }

    if (this.platform === 'linux') {
      const zArgs = ['--file-selection', '--directory', `--title=${title}`, ...(validDefault ? [`--filename=${validDefault}/`] : [])];
      let res = await this.execDialog('zenity', zArgs);
      if (res.error) res = await this.execDialog('kdialog', ['--getexistingdirectory', validDefault ?? homedir(), '--title', title]);
      if (res.error || res.timedOut || res.code !== 0) return fallback(failReason(res, 'Dialog command'));
      const picked = res.stdout.trim();
      return picked ? { cancelled: false, path: picked } : fallback('Empty selected path');
    }

    return fallback(`Native folder picker is unsupported on platform "${this.platform}"`);
  }

  /** Lists child folders for a target directory alongside available filesystem roots. */
  listDirectory(input?: ListDirInput): ListDirResult {
    if (typeof input?.dirPath === 'string' && input.dirPath.includes('\0')) throw new Error('Directory path contains invalid null byte');
    const roots = this.resolveRoots();
    const home = homedir();
    const targetRaw = input?.dirPath?.trim() ? input.dirPath.trim() : (home && existsSync(home) ? home : (roots[0] ?? '.'));
    const currentPath = resolve(targetRaw);
    if (!existsSync(currentPath) || !statSync(currentPath).isDirectory()) throw new Error(`Directory does not exist: ${currentPath}`);

    const parent = dirname(currentPath);
    const includeHidden = Boolean(input?.includeHidden);
    const entries: DirEntryView[] = [];
    for (const entry of readdirSync(currentPath, { withFileTypes: true })) {
      if (!entry.isDirectory() || (!includeHidden && entry.name.startsWith('.'))) continue;
      const full = join(currentPath, entry.name);
      entries.push({ name: entry.name, path: full, isGitRepo: existsSync(join(full, '.git')) });
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    return { currentPath, parentPath: parent === currentPath ? null : parent, roots, entries };
  }

  /** Validates and creates a direct child folder inside `parentPath`. */
  createDirectory(input: CreateDirInput): CreateDirResult {
    if (!input || typeof input.parentPath !== 'string' || input.parentPath.includes('\0') || !input.parentPath.trim()) {
      throw new Error('Parent directory path must be a non-empty valid path');
    }
    const parentPath = resolve(input.parentPath.trim());
    if (!existsSync(parentPath) || !statSync(parentPath).isDirectory()) throw new Error(`Parent directory does not exist: ${parentPath}`);

    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name === '.' || name.includes('\0') || name.includes('/') || name.includes('\\') || name.includes('..')) {
      throw new Error('Folder name is invalid');
    }
    const target = resolve(parentPath, name);
    const rel = relative(parentPath, target);
    if (!rel || rel !== name || isAbsolute(rel) || dirname(target) !== parentPath) throw new Error('Folder path must resolve directly inside parentPath');
    if (existsSync(target)) throw new Error(`Directory already exists: ${target}`);

    mkdirSync(target, { recursive: false });
    return { createdPath: target, name };
  }

  private resolveRoots(): string[] {
    if (this.platform !== 'win32') return ['/'];
    const roots: string[] = [];
    const home = homedir();
    if (home && existsSync(home)) roots.push(resolve(home));
    for (let code = 67; code <= 90; code += 1) {
      const drive = `${String.fromCharCode(code)}:\\`;
      if (existsSync(drive) && !roots.some((r) => r.toLowerCase() === drive.toLowerCase())) roots.push(drive);
    }
    return roots.length > 0 ? roots : ['C:\\'];
  }

  private execDialog(command: string, args: string[]): Promise<ExecResult> {
    return new Promise((resolvePromise) => {
      let settled = false, stdout = '', stderr = '', timer: ReturnType<typeof setTimeout> | undefined;
      const done = (res: ExecResult): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolvePromise(res);
      };
      try {
        const child = this.spawnFn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        timer = setTimeout(() => { try { child.kill?.(); } catch { /* ignore */ } done({ code: null, stdout, stderr, timedOut: true }); }, this.timeoutMs);
        child.stdout?.on('data', (chunk: Buffer | string) => { stdout += String(chunk); });
        child.stderr?.on('data', (chunk: Buffer | string) => { stderr += String(chunk); });
        child.on('error', (error: Error) => done({ code: null, stdout, stderr, error }));
        child.on('close', (code: number | null) => done({ code, stdout, stderr }));
      } catch (err) {
        done({ code: null, stdout, stderr, error: err instanceof Error ? err : new Error(String(err)) });
      }
    });
  }
}
