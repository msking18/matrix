/**
 * @fileoverview Lightweight post-edit syntax diagnostics and explicit `get_diagnostics` tool
 * (in-process JSON parse, Node `--check` for JS/TS, best-effort `py_compile`, and optional `tsc --noEmit`).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { extname, join, relative, resolve, sep } from 'node:path';
import { resolveScopedReadPath } from '../../workspace/workspace-scope.helper.ts';
import type { WorkspaceFolderConfig } from '../../workspace/workspace-settings-store.ts';

export interface DiagnosticEntry {
  file: string;
  line?: number;
  column?: number;
  severity: 'error' | 'warning';
  code?: string;
  message: string;
  source: string;
}

const TS_CHECK_EXTS = new Set(['.ts', '.mts', '.cts']);
const JS_CHECK_EXTS = new Set(['.js', '.mjs', '.cjs']);
const ESM_SYNTAX_RE = /^\s*(?:import|export)\s/m;
const MAX_DEFAULT_ITEMS = 50;

function parseJsonError(relPath: string, raw: string): DiagnosticEntry | null {
  try {
    JSON.parse(raw);
    return null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const lineCol = /line\s+(\d+)\s+column\s+(\d+)/i.exec(msg);
    let line: number | undefined;
    let column: number | undefined;
    if (lineCol) {
      line = Number(lineCol[1]);
      column = Number(lineCol[2]);
    } else {
      const posMatch = /position\s+(\d+)/i.exec(msg);
      if (posMatch) {
        const pos = Math.min(raw.length, Number(posMatch[1]));
        const before = raw.slice(0, pos).split('\n');
        line = before.length;
        column = (before[before.length - 1]?.length ?? 0) + 1;
      }
    }
    return {
      file: relPath,
      ...(line !== undefined ? { line } : {}),
      ...(column !== undefined ? { column } : {}),
      severity: 'error',
      code: 'JSON_PARSE',
      message: msg.slice(0, 320),
      source: 'json',
    };
  }
}

function parseNodeCheckStderr(relPath: string, stderr: string): DiagnosticEntry {
  const lines = String(stderr || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const locLine = lines.find((l) => /:\d+(?::\d+)?$/.test(l) || /^.+\(\d+,\d+\)/.test(l));
  const locMatch = locLine ? /:(\d+)(?::(\d+))?$/.exec(locLine) : null;
  const errLine = lines.find((l) => /^(?:SyntaxError|Error|TypeError|ERR_)/i.test(l)) ?? lines[lines.length - 1] ?? 'Syntax check failed';
  return {
    file: relPath,
    ...(locMatch ? { line: Number(locMatch[1]) } : {}),
    ...(locMatch?.[2] ? { column: Number(locMatch[2]) } : {}),
    severity: 'error',
    code: 'SYNTAX',
    message: errLine.slice(0, 360),
    source: 'node-check',
  };
}

function parsePyCompileStderr(relPath: string, stderr: string): DiagnosticEntry {
  const text = String(stderr || '').trim();
  const lineMatch = /line\s+(\d+)/i.exec(text);
  const errLine = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() ?? 'Python syntax error';
  return {
    file: relPath,
    ...(lineMatch ? { line: Number(lineMatch[1]) } : {}),
    severity: 'error',
    code: 'PY_SYNTAX',
    message: errLine.slice(0, 360),
    source: 'py_compile',
  };
}

/** Runs a fast zero-dependency syntax check on a single edited file (`null` if clean or unsupported). */
export function runQuickPostEditDiagnostic(absPath: string, relPath: string): DiagnosticEntry | null {
  if (!absPath || !existsSync(absPath)) return null;
  const ext = extname(absPath).toLowerCase();
  try {
    if (ext === '.json') {
      return parseJsonError(relPath, readFileSync(absPath, 'utf8'));
    }
    if (TS_CHECK_EXTS.has(ext)) {
      const src = readFileSync(absPath, 'utf8');
      let js: string;
      try {
        js = stripTypeScriptTypes(src, { mode: 'strip' });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/unsupported/i.test(msg)) {
          try { js = stripTypeScriptTypes(src, { mode: 'transform' }); }
          catch (err2) { return { file: relPath, severity: 'error', code: 'TS_SYNTAX', message: (err2 instanceof Error ? err2.message : String(err2)).slice(0, 360), source: 'strip-types' }; }
        } else {
          return { file: relPath, severity: 'error', code: 'TS_SYNTAX', message: msg.slice(0, 360), source: 'strip-types' };
        }
      }
      try {
        execFileSync(process.execPath, ['--check', '--input-type=module'], { input: js, timeout: 2500, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        return null;
      } catch (err) {
        const stderr = (err as { stderr?: string; message?: string })?.stderr || (err as { message?: string })?.message || '';
        return parseNodeCheckStderr(relPath, String(stderr));
      }
    }
    if (JS_CHECK_EXTS.has(ext)) {
      const src = readFileSync(absPath, 'utf8');
      const inputType = ext === '.cjs' ? 'commonjs' : (ext === '.mjs' || ESM_SYNTAX_RE.test(src) ? 'module' : 'commonjs');
      try {
        execFileSync(process.execPath, ['--check', `--input-type=${inputType}`], { input: src, timeout: 2500, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        return null;
      } catch (err) {
        const stderr = (err as { stderr?: string; message?: string })?.stderr || (err as { message?: string })?.message || '';
        return parseNodeCheckStderr(relPath, String(stderr));
      }
    }
    if (ext === '.py') {
      try {
        execFileSync('python', ['-m', 'py_compile', absPath], { timeout: 2500, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        return null;
      } catch (err) {
        const code = (err as { code?: string })?.code;
        if (code === 'ENOENT') return null;
        const stderr = (err as { stderr?: string })?.stderr || '';
        return parsePyCompileStderr(relPath, String(stderr));
      }
    }
  } catch { /* never fail file mutation because diagnostics crashed */ }
  return null;
}

function parseTscOutput(wsDir: string, raw: string): DiagnosticEntry[] {
  const out: DiagnosticEntry[] = [];
  const re = /^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s+(.+)$/;
  for (const line of String(raw || '').split(/\r?\n/)) {
    const m = re.exec(line.trim());
    if (!m) continue;
    const rawFile = m[1]!;
    const normFile = relative(resolve(wsDir), resolve(wsDir, rawFile)).split(sep).join('/') || rawFile.replace(/\\/g, '/');
    out.push({
      file: normFile.startsWith('..') ? rawFile.replace(/\\/g, '/') : normFile,
      line: Number(m[2]),
      column: Number(m[3]),
      severity: m[4] === 'warning' ? 'warning' : 'error',
      code: m[5],
      message: m[6]!.trim().slice(0, 360),
      source: 'tsc',
    });
  }
  return out;
}

/** Runs structured syntax and optional local TypeScript (`tsc --noEmit`) diagnostics for the workspace. */
export function runGetDiagnostics(wsDir: string, args: Record<string, unknown>, folders?: WorkspaceFolderConfig): string {
  const rawPaths = Array.isArray(args.filePaths)
    ? args.filePaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0).slice(0, 50)
    : [];
  const includeTypecheck = args.includeTypecheck !== false;
  const maxItems = typeof args.maxItems === 'number' && Number.isFinite(args.maxItems)
    ? Math.max(1, Math.min(200, Math.floor(args.maxItems)))
    : MAX_DEFAULT_ITEMS;

  const diagnostics: DiagnosticEntry[] = [];
  const checkedFiles: string[] = [];
  const filterSet = new Set<string>();

  for (const fp of rawPaths) {
    try {
      const resolved = resolveScopedReadPath(wsDir, fp, folders);
      checkedFiles.push(resolved.rel);
      filterSet.add(resolved.rel.toLowerCase());
      const diag = runQuickPostEditDiagnostic(resolved.abs, resolved.rel);
      if (diag) diagnostics.push(diag);
    } catch (err) {
      diagnostics.push({ file: fp, severity: 'error', code: 'PATH', message: err instanceof Error ? err.message : String(err), source: 'diagnostics' });
    }
  }

  let typecheckRan = false;
  const tsconfigPath = join(wsDir, 'tsconfig.json');
  const tscBin = join(wsDir, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
  if (includeTypecheck && existsSync(tsconfigPath) && existsSync(tscBin)) {
    typecheckRan = true;
    try {
      execFileSync(tscBin, ['--noEmit', '--pretty', 'false'], {
        cwd: wsDir, timeout: 15_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
        shell: process.platform === 'win32',
      });
    } catch (err) {
      const combined = `${(err as { stdout?: string })?.stdout || ''}\n${(err as { stderr?: string })?.stderr || ''}`;
      const tscDiags = parseTscOutput(wsDir, combined);
      for (const d of tscDiags) {
        if (filterSet.size > 0 && !filterSet.has(d.file.toLowerCase())) continue;
        if (!diagnostics.some((e) => e.file === d.file && e.line === d.line && e.message === d.message)) diagnostics.push(d);
      }
    }
  }

  const errorCount = diagnostics.filter((d) => d.severity === 'error').length;
  const warningCount = diagnostics.filter((d) => d.severity === 'warning').length;
  const truncated = diagnostics.length > maxItems;
  return JSON.stringify({
    ok: true,
    errorCount,
    warningCount,
    checkedFiles,
    typecheckRan,
    truncated,
    diagnostics: diagnostics.slice(0, maxItems),
  });
}
