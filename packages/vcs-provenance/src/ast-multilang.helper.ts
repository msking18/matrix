/**
 * @fileoverview Multi-language AST symbol extractors for Python (indentation-based),
 * Go, and Rust with file-extension dispatch and source-based auto-detection.
 */
import path from 'node:path';
import type { AstSymbolRange } from './vcs-types.ts';

export type AstLanguage = 'ts' | 'python' | 'go' | 'rust';
const EXT_LANG: Record<string, AstLanguage> = {
  '.py': 'python', '.pyi': 'python', '.pyw': 'python', '.go': 'go', '.rs': 'rust',
  '.ts': 'ts', '.tsx': 'ts', '.mts': 'ts', '.cts': 'ts', '.js': 'ts', '.jsx': 'ts', '.mjs': 'ts', '.cjs': 'ts',
};
const PY_RE = /^\s*(?:async\s+)?def\s+[A-Za-z_]\w*\s*\(|^\s*class\s+[A-Za-z_]\w*\s*(?:\([^)]*\))?\s*:/m;
const GO_RE = /^\s*package\s+[A-Za-z_]\w*\b|^\s*func\s+(?:\([^)]+\)\s*)?[A-Za-z_]\w*\s*(?:\[|\()/m;
const RS_RE = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+[A-Za-z_]\w*\s*(?:<|\()|^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|trait|impl)\s+[A-Za-z_<]/m;

/** Determines language from `filePath` extension, falling back to source heuristics. */
export function detectAstLanguage(sourceCode: string, filePath?: string): AstLanguage {
  const mapped = filePath ? EXT_LANG[path.extname(filePath).toLowerCase()] : undefined;
  if (mapped) return mapped;
  return PY_RE.test(sourceCode) ? 'python' : GO_RE.test(sourceCode) ? 'go' : RS_RE.test(sourceCode) ? 'rust' : 'ts';
}

const indentOf = (l: string): number => (l.match(/^[ \t]*/)![0] ?? '').replace(/\t/g, '    ').length;
const oddTriple = (s: string, tok: '"""' | "'''"): boolean => (s.split(tok).length - 1) % 2 === 1;

function extractPythonSymbols(sourceCode: string): AstSymbolRange[] {
  const [lines, symbols]: [string[], AstSymbolRange[]] = [sourceCode.split(/\r?\n/), []];
  const stack: Array<{ symbolPath: string; startLine: number; indent: number; lastLine: number }> = [];
  let [triple, sigParen] = [null as '"""' | "'''" | null, 0];
  const closeTo = (minIndent: number): void => {
    while (stack.length > 0 && stack[stack.length - 1]!.indent >= minIndent) {
      const c = stack.pop()!; symbols.push({ symbolPath: c.symbolPath, startLine: c.startLine, endLine: c.lastLine });
    }
  };
  for (let i = 0; i < lines.length; i++) {
    const [lineNum, line] = [i + 1, lines[i]!];
    if (triple) { for (const s of stack) s.lastLine = lineNum; if (oddTriple(line, triple)) triple = null; continue; }
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = indentOf(line);
    if (sigParen === 0) closeTo(indent);
    for (const s of stack) s.lastLine = lineNum;
    const codePart = trimmed.split('#')[0] ?? '';
    const m = sigParen === 0 ? trimmed.match(/^(?:class\s+([A-Za-z_]\w*)\b|(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\()/) : null;
    if (m) {
      const parent = stack[stack.length - 1];
      const name = (m[1] ?? m[2])!;
      stack.push({ symbolPath: parent ? `${parent.symbolPath}.${name}` : name, startLine: lineNum, indent, lastLine: lineNum });
    }
    if (m || sigParen > 0) for (const ch of codePart) { if (ch === '(') sigParen++; else if (ch === ')' && sigParen > 0) sigParen--; }
    if (oddTriple(codePart, '"""')) triple = '"""'; else if (oddTriple(codePart, "'''")) triple = "'''";
  }
  closeTo(-1);
  return symbols.sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine);
}

function stripBraceCode(line: string, st: { inBlock: boolean; quote: string | null }, lang: 'go' | 'rust'): string {
  let out = '';
  for (let i = 0; i < line.length; i++) {
    const [ch, next] = [line[i]!, line[i + 1] ?? ''];
    if (st.inBlock) { if (ch === '*' && next === '/') { st.inBlock = false; i++; } continue; }
    if (st.quote !== null) { if (ch === '\\' && st.quote !== '`') { i++; continue; } if (ch === st.quote) st.quote = null; continue; }
    if (ch === '/' && next === '*') { st.inBlock = true; i++; continue; }
    if (ch === '/' && next === '/') break;
    if (ch === '"' || (lang === 'go' && (ch === '`' || ch === "'"))) { st.quote = ch; continue; }
    if (lang === 'rust' && ch === "'") {
      if (next === '\\') { const end = line.indexOf("'", i + 2); if (end !== -1) { i = end; continue; } }
      else if (line[i + 2] === "'") { i += 2; continue; }
    }
    out += ch;
  }
  return out;
}

function matchBraceDecl(trimmed: string, lang: 'go' | 'rust'): { name: string; isContainer: boolean } | null {
  if (lang === 'go') {
    const r = trimmed.match(/^func\s*\([^)]*?\*?\s*([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\)\s*([A-Za-z_]\w*)\s*(?:\[|\()/);
    if (r) return { name: `${r[1]}.${r[2]}`, isContainer: false };
    const f = trimmed.match(/^func\s+([A-Za-z_]\w*)\s*(?:\[|\()/) ?? trimmed.match(/^type\s+([A-Za-z_]\w*)(?:\[[^\]]*\])?\s+(?:struct|interface)\b/);
    return f ? { name: f[1]!, isContainer: false } : null;
  }
  const fn = trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]*"\s+)?(?:fn|struct|enum)\s+([A-Za-z_]\w*)\b/);
  if (fn) return { name: fn[1]!, isContainer: false };
  const tr = trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?trait\s+([A-Za-z_]\w*)\b/);
  if (tr) return { name: tr[1]!, isContainer: true };
  if (!/^(?:unsafe\s+)?impl\b/.test(trimmed)) return null;
  const head = trimmed.split(/\bwhere\b|\{/)[0] ?? '';
  const name = head.match(/\bfor\s+([A-Za-z_]\w*)/)?.[1] ?? head.match(/^.*?impl(?:\s*<[^>]*>)?\s+([A-Za-z_]\w*)/)?.[1];
  return name ? { name, isContainer: true } : null;
}

/** Extracts Python, Go, or Rust AST symbol blocks with 1-based line ranges. */
export function extractMultilangSymbols(sourceCode: string, lang: Exclude<AstLanguage, 'ts'>): AstSymbolRange[] {
  if (lang === 'python') return extractPythonSymbols(sourceCode);
  const [lines, symbols]: [string[], AstSymbolRange[]] = [sourceCode.split(/\r?\n/), []];
  const scopes: Array<{ symbolPath: string; startLine: number; openDepth: number; isContainer: boolean }> = [];
  const lex = { inBlock: false, quote: null as string | null };
  let [depth, pending] = [0, null as { name: string; startLine: number; depth: number; isContainer: boolean } | null];
  for (let i = 0; i < lines.length; i++) {
    const [lineNum, code] = [i + 1, stripBraceCode(lines[i]!, lex, lang)];
    if (code.trim() && !pending) { const d = matchBraceDecl(code.trim(), lang); if (d) pending = { ...d, startLine: lineNum, depth }; }
    for (const ch of code) {
      if (ch === '{') {
        depth++;
        if (pending && depth === pending.depth + 1) {
          const parent = scopes[scopes.length - 1];
          scopes.push({ symbolPath: parent?.isContainer ? `${parent.symbolPath}.${pending.name}` : pending.name, startLine: pending.startLine, openDepth: depth, isContainer: pending.isContainer });
          pending = null;
        }
      } else if (ch === '}') {
        depth = Math.max(0, depth - 1);
        while (scopes.length > 0 && scopes[scopes.length - 1]!.openDepth > depth) { const c = scopes.pop()!; symbols.push({ symbolPath: c.symbolPath, startLine: c.startLine, endLine: lineNum }); }
        if (pending && depth < pending.depth) pending = null;
      } else if (ch === ';' && pending && depth === pending.depth) pending = null;
    }
  }
  return symbols.sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine);
}
