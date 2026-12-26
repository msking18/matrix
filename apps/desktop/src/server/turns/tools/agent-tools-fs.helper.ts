/**
 * @fileoverview Upgraded workspace file read, gitignore-aware listing, and ripgrep/JS search tools.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createGitignoreMatcher, IMMUTABLE_IGNORED_DIRS } from '../../../../../../packages/sandbox/src/index.ts';
import { createCleanProcessEnv, maskDotEnvContent } from '../../../../../../packages/security-vault/src/index.ts';
import { resolveScopedReadPath } from '../../workspace/workspace-scope.helper.ts';
import type { WorkspaceFolderConfig } from '../../workspace/workspace-settings-store.ts';
import { formatBoundedReadFile } from './tool-output-budget.helper.ts';
import { normQuickChatRel, type ScopedToolParams } from './tool-snapshot.helper.ts';

const normSeg = (s: string): string => s.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
const segMatch = (relPath: string, folder: string): boolean => {
  const r = normSeg(relPath).toLowerCase(), f = normSeg(folder).toLowerCase();
  return Boolean(f) && (r === f || r.startsWith(`${f}/`));
};

function globToRegex(pattern: string): RegExp {
  const p = pattern.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  let re = p.includes('/') ? '^' : '(?:^|/)';
  for (let i = 0; i < p.length; i++) {
    const ch = p[i]!;
    if (ch === '*' && p[i + 1] === '*') { i++; if (p[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*'; }
    else if (ch === '*') re += '[^/]*';
    else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`${re}$`, process.platform === 'win32' ? 'i' : '');
}

function getExternalRoots(folders?: WorkspaceFolderConfig): Array<{ tag: string; root: string }> {
  const out: Array<{ tag: string; root: string }> = [], used = new Set<string>();
  for (const ext of folders?.externalFolders ?? []) {
    const root = resolve(ext);
    if (!existsSync(root)) continue;
    const base = basename(root) || 'ext';
    let tag = base, n = 1;
    while (used.has(tag.toLowerCase())) tag = `${base}-${++n}`;
    used.add(tag.toLowerCase());
    out.push({ tag, root });
  }
  return out;
}

function walkGitignored(opts: {
  wsDir: string; startDirAbs: string; folders?: WorkspaceFolderConfig; limit: number;
  maxDepth: number; includeDirs: boolean; globRe: RegExp | null; externalRoot?: string; startPrefix?: string;
}): { entries: string[]; truncated: boolean } {
  const out: string[] = [];
  let truncated = false;
  const walkRoot = (dirAbs: string, rootDir: string, pfx: string, applyRules: boolean): void => {
    const rootReal = realpathSync(resolve(rootDir)), ig = createGitignoreMatcher(rootReal);
    const visit = (curDir: string, depth: number): void => {
      let ents;
      try { ents = readdirSync(curDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { return; }
      for (const e of ents) {
        if (IMMUTABLE_IGNORED_DIRS.has(e.name)) continue;
        try {
          const childReal = realpathSync(join(curDir, e.name));
          const rel = relative(rootReal, childReal).split(sep).join('/');
          if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
          const isDir = e.isDirectory();
          if (ig.isIgnored(rel, isDir)) continue;
          if (applyRules) {
            if ((opts.folders?.excludedSubdirs ?? []).some((ex) => segMatch(rel, ex))) continue;
            const inc = opts.folders?.includedSubdirs ?? [];
            if (inc.length > 0 && !inc.some((i) => segMatch(rel, i) || (isDir && segMatch(i, rel)))) continue;
          }
          const disp = pfx ? `${pfx}/${rel}` : rel;
          if (isDir) {
            if (opts.includeDirs && (!opts.globRe || opts.globRe.test(disp))) {
              if (out.length >= opts.limit) { truncated = true; return; }
              out.push(`${disp}/`);
            }
            if (depth < opts.maxDepth) { visit(childReal, depth + 1); if (truncated) return; }
          } else if (e.isFile() && (!opts.globRe || opts.globRe.test(disp))) {
            if (out.length >= opts.limit) { truncated = true; return; }
            out.push(disp);
          }
        } catch { /* skip broken symlinks */ }
      }
    };
    visit(dirAbs, 1);
  };
  walkRoot(opts.startDirAbs, opts.externalRoot ?? opts.wsDir, opts.startPrefix ?? '', !opts.externalRoot);
  if (!truncated && !opts.externalRoot && realpathSync(opts.startDirAbs) === realpathSync(resolve(opts.wsDir))) {
    for (const { tag, root } of getExternalRoots(opts.folders)) {
      if (truncated) break;
      try { walkRoot(realpathSync(root), root, `@ext/${tag}`, false); } catch { /* skip */ }
    }
  }
  return { entries: out, truncated };
}

/** Reads a workspace file with binary NUL detection and bounded line pagination. */
export function runReadFile(p: ScopedToolParams): { output: string } {
  const relRead = p.mode === 'quick_chat' ? normQuickChatRel(p.wsDir, String(p.args.filePath ?? p.args.path ?? ''), false) : String(p.args.filePath ?? p.args.path ?? '');
  const resolved = resolveScopedReadPath(p.wsDir, relRead, p.folders);
  const base = basename(resolved.abs).toLowerCase();
  if (/^(?:.+\.(?:pem|key|p12|pfx)|client_secret.*\.json|.*service[-_]?account.*\.json|.*credentials.*\.json|secrets\.(?:json|ya?ml|toml)|\.(?:npmrc|pypirc|netrc)|id_(?:rsa|ed25519|ecdsa))$/i.test(base)) {
    throw new Error(`Access denied for protected secret/key file: ${resolved.rel}`);
  }
  const buf = readFileSync(resolved.abs);
  if (buf.includes(0)) return { output: `[Binary file: ${resolved.rel} (${buf.length} bytes)]` };
  let rawText = buf.toString('utf8');
  if ((base === '.env' || base.startsWith('.env.')) && !/^\.env\.(example|sample|template)$/i.test(base)) {
    rawText = maskDotEnvContent(rawText);
  }
  const lines = rawText.split(/\r?\n/);
  const start = Math.max(1, Number(p.args.startLine ?? 1) || 1), end = Math.min(lines.length, Number(p.args.endLine ?? start + 249) || lines.length);
  const body = formatBoundedReadFile(lines, start, end);
  const suffix = end < lines.length && !body.includes('pass startLine=') ? `\n…[Showing lines ${start}-${end} of ${lines.length}; pass startLine=${end + 1} to continue]` : '';
  return { output: `${body}${suffix}` };
}

/** Lists workspace files respecting `.gitignore`, `WorkspaceFolderConfig`, depth, dirs, and glob. */
export function runListFiles(p: ScopedToolParams): { output: string } {
  const dirArg = typeof p.args.dirPath === 'string' ? (p.mode === 'quick_chat' ? normQuickChatRel(p.wsDir, p.args.dirPath, true) : p.args.dirPath) : '.';
  const resolved = resolveScopedReadPath(p.wsDir, dirArg, p.folders);
  const limit = Math.min(500, Math.max(1, Number(p.args.limit ?? 200) || 200));
  const maxDepth = typeof p.args.maxDepth === 'number' && Number.isFinite(p.args.maxDepth) && p.args.maxDepth >= 1 ? Math.floor(p.args.maxDepth) : Infinity;
  const globRe = typeof p.args.glob === 'string' && p.args.glob.trim() ? globToRegex(p.args.glob) : null;
  const startPrefix = resolved.externalRoot ? resolved.rel.split('/').slice(0, 2).join('/') : '';
  const { entries, truncated } = walkGitignored({ wsDir: p.wsDir, startDirAbs: resolved.abs, folders: p.folders, limit, maxDepth, includeDirs: Boolean(p.args.includeDirs), globRe, externalRoot: resolved.externalRoot, startPrefix });
  return { output: entries.length === 0 ? '(no files)' : (truncated ? `${entries.join('\n')}\n[Truncated at ${limit} entries]` : entries.join('\n')) };
}

/** Searches workspace files via `rg` when safe, falling back cleanly to `.gitignore`-aware JS search. */
export function runSearchFiles(p: ScopedToolParams): { output: string } {
  const query = String(p.args.query ?? '').trim();
  if (!query) throw new Error('search_files requires a non-empty query.');
  const isRegex = Boolean(p.args.isRegex), caseSensitive = isRegex && /[A-Z]/.test(query);
  if (isRegex) { try { new RegExp(query); } catch (e) { throw new Error(`Invalid regex in search_files: ${(e as Error).message}`); } }
  const fileGlob = typeof p.args.fileGlob === 'string' ? p.args.fileGlob.trim() : '';
  const ctxLines = Math.min(3, Math.max(0, Math.floor(Number(p.args.contextLines ?? 0) || 0)));
  const dirArg = typeof p.args.dirPath === 'string' ? (p.mode === 'quick_chat' ? normQuickChatRel(p.wsDir, p.args.dirPath, true) : p.args.dirPath) : '.';
  const resolved = resolveScopedReadPath(p.wsDir, dirArg, p.folders);
  let targetIsFile = false;
  try { targetIsFile = statSync(resolved.abs).isFile(); } catch { /* handled below */ }
  if (!targetIsFile && !resolved.externalRoot && !(p.folders?.includedSubdirs?.length) && !(p.folders?.externalFolders?.length)) {
    const rgArgs = ['--no-heading', '--line-number', '--color=never', '--no-require-git', '--max-count=10', '--glob', '!.git/**', '--glob', '!node_modules/**', '--glob', '!.matrix/**', '--glob', '!.env', '--glob', '!.env.*', '--glob', '.env.example', '--glob', '.env.sample', '--glob', '.env.template', '--glob', '!*.pem', '--glob', '!*.key', '--glob', '!*.p12', '--glob', '!*.pfx', '--glob', '!*client_secret*.json', '--glob', '!*service*account*.json', '--glob', '!*credentials*.json', '--glob', '!secrets.*'];
    for (const ex of p.folders?.excludedSubdirs ?? []) rgArgs.push('--glob', `!${normSeg(ex)}/**`);
    if (!isRegex) rgArgs.push('-F', '-i'); else if (!caseSensitive) rgArgs.push('-i');
    if (fileGlob) rgArgs.push('-g', fileGlob);
    if (ctxLines > 0) rgArgs.push('-C', String(ctxLines));
    rgArgs.push('--', query, '.');
    const rg = spawnSync('rg', rgArgs, { cwd: resolved.abs, env: createCleanProcessEnv(process.env), timeout: 8000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8', windowsHide: true });
    if (!rg.error && (rg.status === 0 || rg.status === 1)) {
      if (rg.status === 1 || !rg.stdout.trim()) return { output: '(no matches)' };
      const prefix = resolved.rel && resolved.rel !== '.' ? `${resolved.rel}/` : '', out: string[] = [];
      let matches = 0, truncated = false;
      for (const raw of rg.stdout.replace(/\r\n/g, '\n').split('\n')) {
        if (!raw) continue;
        if (raw === '--') { if (out.length) out.push('--'); continue; }
        const clean = raw.replace(/^\.[\\/]/, '').replace(/\\/g, '/');
        if (/^[^:]+:\d+:/.test(clean)) { if (matches >= 50) { truncated = true; break; } matches++; }
        out.push(`${prefix}${clean}`.slice(0, 240));
      }
      return { output: truncated ? `${out.join('\n')}\n[Truncated at 50 matches]` : out.join('\n') || '(no matches)' };
    }
  }
  const globRe = fileGlob ? globToRegex(fileGlob) : null;
  const startPrefix = resolved.externalRoot ? resolved.rel.split('/').slice(0, 2).join('/') : '';
  const files = targetIsFile
    ? [resolved.rel]
    : walkGitignored({ wsDir: p.wsDir, startDirAbs: resolved.abs, folders: p.folders, limit: 400, maxDepth: Infinity, includeDirs: false, globRe, externalRoot: resolved.externalRoot, startPrefix }).entries;
  const matcher = isRegex ? new RegExp(query, caseSensitive ? '' : 'i') : null, needle = query.toLowerCase(), out: string[] = [];
  let matches = 0, truncated = false;
  for (const rel of files) {
    if (truncated) break;
    try {
      const full = resolveScopedReadPath(p.wsDir, rel, p.folders).abs;
      if (statSync(full).size > 524288) continue;
      const buf = readFileSync(full);
      if (buf.includes(0)) continue;
      const lines = buf.toString('utf8').split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (!(matcher ? matcher.test(lines[i]!) : lines[i]!.toLowerCase().includes(needle))) continue;
        if (matches >= 50) { truncated = true; break; }
        matches++;
        for (let c = Math.max(0, i - ctxLines); c <= Math.min(lines.length - 1, i + ctxLines); c++) {
          out.push(`${rel}${c === i ? `:${c + 1}: ` : `-${c + 1}- `}${lines[c]!.trim().slice(0, 180)}`);
        }
      }
    } catch { /* skip unreadable */ }
  }
  return { output: out.length ? (truncated ? `${out.join('\n')}\n[Truncated at 50 matches]` : out.join('\n')) : '(no matches)' };
}
