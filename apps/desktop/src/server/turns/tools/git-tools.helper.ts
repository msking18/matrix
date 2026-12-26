/**
 * @fileoverview Argv-only structured Git tools (`git_status`, `git_diff`, `git_commit`)
 * with secret-file commit blocking and bounded diff output.
 */
import { execFileSync } from 'node:child_process';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { isProtectedWorkspacePath } from '../../../../../../packages/security-vault/src/index.ts';

const DEFAULT_DIFF_CHARS = 16_000;
const SENSITIVE_FILE_RE = /^(?:\.env(?:\..+)?|.+\.(?:pem|key|p12|pfx))$/i;

function execGit(wsDir: string, argv: string[], timeout = 15_000): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync('git', argv, {
      cwd: wsDir,
      encoding: 'utf8',
      timeout,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return { ok: true, stdout, stderr: '' };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, stdout: String(e.stdout ?? ''), stderr: String(e.stderr || e.message || 'git command failed') };
  }
}

function isSensitiveRelPath(wsDir: string, relPath: string): boolean {
  const clean = relPath.trim().replace(/\\/g, '/');
  if (!clean) return false;
  if (SENSITIVE_FILE_RE.test(basename(clean))) return true;
  if (clean.split('/').some((seg) => seg === '.env' || seg.startsWith('.env.'))) return true;
  return isProtectedWorkspacePath(resolve(wsDir, clean), wsDir).blocked;
}

function containRelPath(wsDir: string, rawPath: string): string {
  const root = resolve(wsDir);
  const abs = resolve(root, rawPath.trim());
  const rel = relative(root, abs);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Path "${rawPath}" escapes workspace directory.`);
  }
  return rel.split(sep).join('/');
}

/** Returns structured status for the active workspace Git repository. */
export function runGitStatus(wsDir: string): string {
  const res = execGit(wsDir, ['status', '--porcelain=v1', '-b']);
  if (!res.ok) {
    if (/not a git repository/i.test(res.stderr)) return JSON.stringify({ ok: true, isGitRepo: false });
    return JSON.stringify({ ok: false, isGitRepo: false, error: res.stderr.trim() });
  }
  let branch = '';
  let ahead = 0;
  let behind = 0;
  const staged: Array<{ path: string; status: string }> = [];
  const unstaged: Array<{ path: string; status: string }> = [];
  const untracked: string[] = [];
  const conflicted: string[] = [];

  for (const rawLine of res.stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    if (rawLine.startsWith('## ')) {
      const header = rawLine.slice(3).trim();
      const [namePart, trackPart] = header.split('...');
      branch = (namePart || '').replace(/^No commits yet on\s+/i, '').trim();
      if (trackPart) {
        const a = /ahead\s+(\d+)/i.exec(trackPart);
        const b = /behind\s+(\d+)/i.exec(trackPart);
        if (a) ahead = Number(a[1]);
        if (b) behind = Number(b[1]);
      }
      continue;
    }
    const xy = rawLine.slice(0, 2);
    const file = rawLine.slice(3).trim().replace(/^"|"$/g, '');
    if (xy === '??') { untracked.push(file); continue; }
    if (xy === 'UU' || xy === 'AA' || xy === 'DD' || xy.includes('U')) { conflicted.push(file); continue; }
    if (xy[0] && xy[0] !== ' ') staged.push({ path: file, status: xy[0]! });
    if (xy[1] && xy[1] !== ' ') unstaged.push({ path: file, status: xy[1]! });
  }

  return JSON.stringify({ ok: true, isGitRepo: true, branch, ahead, behind, staged, unstaged, untracked, conflicted });
}

/** Returns bounded structured diff stats and unified diff text. */
export function runGitDiff(wsDir: string, args: Record<string, unknown>): string {
  const staged = Boolean(args.staged);
  const statOnly = Boolean(args.statOnly);
  const maxChars = typeof args.maxChars === 'number' && Number.isFinite(args.maxChars)
    ? Math.max(500, Math.min(48_000, Math.floor(args.maxChars)))
    : DEFAULT_DIFF_CHARS;
  const baseRef = typeof args.baseRef === 'string' ? args.baseRef.trim() : '';
  if (baseRef && baseRef.startsWith('-')) throw new Error('Invalid baseRef: cannot start with "-".');
  const filePath = typeof args.filePath === 'string' && args.filePath.trim() ? containRelPath(wsDir, args.filePath) : '';

  const common: string[] = [];
  if (staged) common.push('--cached');
  if (baseRef) common.push(baseRef);
  const tail = filePath ? ['--', filePath] : [];

  const statRes = execGit(wsDir, ['diff', '--numstat', ...common, ...tail]);
  if (!statRes.ok) {
    return JSON.stringify({ ok: false, error: statRes.stderr.trim() || 'git diff failed' });
  }
  const files: Array<{ path: string; insertions: number; deletions: number }> = [];
  let insertions = 0;
  let deletions = 0;
  for (const line of statRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [ins, del, p] = line.split('\t');
    if (!p) continue;
    const insN = ins === '-' ? 0 : Number(ins) || 0;
    const delN = del === '-' ? 0 : Number(del) || 0;
    insertions += insN;
    deletions += delN;
    files.push({ path: p, insertions: insN, deletions: delN });
  }

  let diff = '';
  let truncated = false;
  if (!statOnly) {
    const diffRes = execGit(wsDir, ['diff', ...common, ...tail]);
    if (!diffRes.ok) return JSON.stringify({ ok: false, error: diffRes.stderr.trim() || 'git diff failed' });
    diff = diffRes.stdout;
    if (diff.length > maxChars) {
      diff = `${diff.slice(0, maxChars)}\n... [truncated ${diff.length - maxChars} chars]`;
      truncated = true;
    }
  }

  return JSON.stringify({ ok: true, staged, filesChanged: files.length, insertions, deletions, files, diff, truncated });
}

/** Safely stages requested files and creates a Git commit (blocks secrets, never passes `--no-verify`). */
export function runGitCommit(wsDir: string, args: Record<string, unknown>): string {
  const message = typeof args.message === 'string' ? args.message.trim() : '';
  if (!message) throw new Error('git_commit requires a non-empty commit message.');
  const stageAll = Boolean(args.stageAll);
  const rawFiles = Array.isArray(args.files)
    ? args.files.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
    : [];

  if (rawFiles.length > 0) {
    const safeFiles: string[] = [];
    for (const f of rawFiles) {
      const rel = containRelPath(wsDir, f);
      if (isSensitiveRelPath(wsDir, rel)) throw new Error(`Refusing to stage sensitive/protected file: "${rel}".`);
      safeFiles.push(rel);
    }
    const addRes = execGit(wsDir, ['add', '--', ...safeFiles]);
    if (!addRes.ok) return JSON.stringify({ ok: false, error: addRes.stderr.trim() || 'git add failed' });
  } else if (stageAll) {
    const addRes = execGit(wsDir, ['add', '-A']);
    if (!addRes.ok) return JSON.stringify({ ok: false, error: addRes.stderr.trim() || 'git add -A failed' });
  }

  const stagedRes = execGit(wsDir, ['diff', '--cached', '--name-only']);
  if (!stagedRes.ok) return JSON.stringify({ ok: false, error: stagedRes.stderr.trim() || 'Failed to inspect staged files' });
  const filesCommitted = stagedRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (filesCommitted.length === 0) return JSON.stringify({ ok: false, error: 'No staged changes to commit.' });

  const sensitive = filesCommitted.filter((f) => isSensitiveRelPath(wsDir, f));
  if (sensitive.length > 0) {
    return JSON.stringify({ ok: false, error: `Refusing to commit sensitive/protected file(s): ${sensitive.join(', ')}. Unstage them first.` });
  }

  const commitRes = execGit(wsDir, ['commit', '-m', message], 30_000);
  if (!commitRes.ok) return JSON.stringify({ ok: false, error: (commitRes.stderr || commitRes.stdout).trim() || 'git commit failed' });

  const hashRes = execGit(wsDir, ['rev-parse', '--short', 'HEAD']);
  const branchRes = execGit(wsDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  return JSON.stringify({
    ok: true,
    commitHash: hashRes.ok ? hashRes.stdout.trim() : '',
    branch: branchRes.ok ? branchRes.stdout.trim() : '',
    summary: commitRes.stdout.trim().split(/\r?\n/)[0] || '',
    filesCommitted,
  });
}
