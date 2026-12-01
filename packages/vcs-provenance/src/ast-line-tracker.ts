/**
 * @fileoverview Structural AST symbol extraction (TS/JS + Python/Go/Rust) and
 * line-content SHA-256 tracking for shift-resilient code provenance (F-10 & ADR D3).
 */

import { createHash, randomUUID } from 'node:crypto';
import type { AuthorType, ProvenanceSpanRecord, ProviderId } from '../../shared-types/src/index.ts';
import type { AstSymbolRange } from './vcs-types.ts';
import { detectAstLanguage, extractMultilangSymbols } from './ast-multilang.helper.ts';

/** Parameters for creating a new provenance span from a code edit. */
export interface CreateProvenanceSpanParams {
  idPrefix?: string; projectId: string; conversationNodeId: string;
  turnId: string; filePath: string; startLine: number; endLine: number; fileContent: string;
  authorType: AuthorType; provider?: ProviderId | null; requestedModelId?: string | null;
  modelId?: string | null; upstreamProvider?: string | null; apiKeyId?: string | null;
  memoryNodeIds?: string[]; costUsd?: number; createdAt?: string;
}

interface ActiveScope { symbolPath: string; startLine: number; openDepth: number; isClass: boolean; }
interface PendingDecl { name: string; startLine: number; depth: number; isClass: boolean; parenDepth: number; }
interface TsLexState { inBlockComment: boolean; quote: string | null; templateDepths: number[]; }

const CONTROL_FLOW = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'throw', 'new', 'super', 'else', 'try']);
const REGEX_KEYWORDS = new Set(['return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete', 'await', 'yield', 'new', 'else', 'do']);
const REGEX_CHARS = new Set(['(', '[', '{', ',', ';', ':', '=', '!', '?', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>']);

/** Computes a SHA-256 hex digest of a trimmed line for shift-resilient tracking. */
export function computeLineContentHash(line: string): string {
  return createHash('sha256').update(line.trim(), 'utf8').digest('hex');
}

function findRegexEnd(line: string, startSlash: number): number {
  let inClass = false;
  for (let i = startSlash + 1; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '\\') { i++; continue; }
    if (ch === '[') { inClass = true; continue; }
    if (ch === ']') { inClass = false; continue; }
    if (ch === '/' && !inClass) return i;
  }
  return -1;
}

function stripStringsAndComments(line: string, state: TsLexState): string {
  let [out, canStartRegex, ident] = ['', true, ''];
  for (let i = 0; i < line.length; i++) {
    const [ch, next] = [line[i]!, line[i + 1] ?? ''];
    if (state.inBlockComment) { if (ch === '*' && next === '/') { state.inBlockComment = false; i++; } continue; }
    if (state.quote !== null) {
      if (ch === '\\') { i++; continue; }
      if (state.quote === '`' && ch === '$' && next === '{') {
        state.templateDepths.push(1); state.quote = null; canStartRegex = true; ident = ''; i++; continue;
      }
      if (ch === state.quote) { state.quote = null; canStartRegex = false; }
      continue;
    }
    if (ch === '/' && next === '*') { state.inBlockComment = true; i++; continue; }
    if (ch === '/' && next === '/') break;
    if (ch === '/' && canStartRegex) {
      const endSlash = findRegexEnd(line, i);
      if (endSlash !== -1) {
        i = endSlash;
        while (i + 1 < line.length && /[a-z]/i.test(line[i + 1]!)) i++;
        canStartRegex = false; ident = ''; continue;
      }
    }
    if (ch === '\'' || ch === '"' || ch === '`') { state.quote = ch; ident = ''; continue; }
    if (state.templateDepths.length > 0) {
      const top = state.templateDepths.length - 1;
      if (ch === '{') state.templateDepths[top]!++;
      else if (ch === '}') {
        state.templateDepths[top]!--;
        if (state.templateDepths[top] === 0) { state.templateDepths.pop(); state.quote = '`'; ident = ''; continue; }
      }
    }
    if (/[A-Za-z0-9_$]/.test(ch)) { ident += ch; canStartRegex = REGEX_KEYWORDS.has(ident); }
    else if (!/\s/.test(ch)) { ident = ''; canStartRegex = REGEX_CHARS.has(ch); }
    else if (ident) { canStartRegex = REGEX_KEYWORDS.has(ident); ident = ''; }
    out += ch;
  }
  return out;
}

function matchDeclaration(trimmed: string, insideClass: boolean): { name: string; isClass: boolean } | null {
  const classMatch = trimmed.match(/^(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/);
  if (classMatch) return { name: classMatch[1]!, isClass: true };
  const ifaceMatch = trimmed.match(/^(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/);
  if (ifaceMatch) return { name: ifaceMatch[1]!, isClass: false };
  const fnMatch = trimmed.match(/^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<|\()/);
  if (fnMatch) return { name: fnMatch[1]!, isClass: false };
  const arrowMatch = trimmed.match(
    /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>\s*(?:\{|$)/,
  );
  if (arrowMatch) return { name: arrowMatch[1]!, isClass: false };
  if (insideClass) {
    const methodMatch = trimmed.match(/^(?:(?:public|private|protected|static|readonly|abstract|override|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/);
    if (methodMatch && !CONTROL_FLOW.has(methodMatch[1]!)) return { name: methodMatch[1]!, isClass: false };
  }
  return null;
}

/**
 * Extracts top-level and nested AST symbol blocks with 1-based line ranges.
 * Supports TypeScript/JavaScript, Python, Go, and Rust via `filePath` extension or auto-detection.
 */
export function extractAstSymbols(sourceCode: string, filePath?: string): AstSymbolRange[] {
  const lang = detectAstLanguage(sourceCode, filePath);
  if (lang !== 'ts') return extractMultilangSymbols(sourceCode, lang);

  const lines = sourceCode.split(/\r?\n/);
  const symbols: AstSymbolRange[] = [];
  const scopes: ActiveScope[] = [];
  const lexState: TsLexState = { inBlockComment: false, quote: null, templateDepths: [] };
  let [depth, pending] = [0, null as PendingDecl | null];

  for (let i = 0; i < lines.length; i++) {
    const [lineNum, code] = [i + 1, stripStringsAndComments(lines[i]!, lexState)];
    const trimmed = code.trim();
    const topScope = scopes[scopes.length - 1];
    const insideClass = Boolean(topScope?.isClass && depth === topScope.openDepth);
    if (trimmed.length > 0 && (!pending || pending.parenDepth === 0)) {
      const decl = matchDeclaration(trimmed, insideClass);
      if (decl !== null) pending = { ...decl, startLine: lineNum, depth, parenDepth: 0 };
    }
    for (const ch of code) {
      if (ch === '(') { if (pending !== null) pending.parenDepth++; }
      else if (ch === ')') { if (pending !== null && pending.parenDepth > 0) pending.parenDepth--; }
      else if (ch === '{') {
        depth++;
        if (pending !== null && pending.parenDepth === 0 && depth === pending.depth + 1) {
          const parent = scopes[scopes.length - 1];
          scopes.push({ symbolPath: parent ? `${parent.symbolPath}.${pending.name}` : pending.name, startLine: pending.startLine, openDepth: depth, isClass: pending.isClass });
          pending = null;
        }
      } else if (ch === '}') {
        depth = Math.max(0, depth - 1);
        while (scopes.length > 0 && scopes[scopes.length - 1]!.openDepth > depth) {
          const closed = scopes.pop()!;
          symbols.push({ symbolPath: closed.symbolPath, startLine: closed.startLine, endLine: lineNum });
        }
        if (pending !== null && depth < pending.depth) pending = null;
      } else if (ch === ';' && pending !== null && pending.parenDepth === 0 && depth === pending.depth) pending = null;
    }
  }
  return symbols.sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine);
}

/** Selects the innermost AST symbol enclosing `[startLine, endLine]`, or `null`. */
export function findEnclosingSymbol(symbols: AstSymbolRange[], startLine: number, endLine: number): string | null {
  let best: AstSymbolRange | null = null;
  for (const sym of symbols) {
    if (sym.startLine <= startLine && sym.endLine >= endLine) {
      if (best === null || sym.endLine - sym.startLine <= best.endLine - best.startLine) best = sym;
    }
  }
  return best?.symbolPath ?? null;
}

/** Builds a complete `DIRTY` `ProvenanceSpanRecord` with line-content hashes and AST symbol path. */
export function createProvenanceSpansFromEdit(params: CreateProvenanceSpanParams): ProvenanceSpanRecord {
  const lines = params.fileContent.split(/\r?\n/);
  const maxLine = Math.max(1, lines.length);
  const startLine = Math.max(1, Math.min(params.startLine, maxLine));
  const endLine = Math.max(startLine, Math.min(params.endLine, maxLine));
  const lineContentHashes = lines.slice(startLine - 1, endLine).map(computeLineContentHash);
  const astSymbolPath = findEnclosingSymbol(extractAstSymbols(params.fileContent, params.filePath), startLine, endLine);
  return {
    id: `${params.idPrefix ?? 'span'}-${randomUUID()}`, projectId: params.projectId,
    conversationNodeId: params.conversationNodeId, turnId: params.turnId, filePath: params.filePath,
    startLine, endLine, astSymbolPath, lineContentHashes, authorType: params.authorType,
    provider: params.provider ?? null, requestedModelId: params.requestedModelId ?? null,
    modelId: params.modelId ?? null, upstreamProvider: params.upstreamProvider ?? null,
    apiKeyId: params.apiKeyId ?? null, memoryNodeIds: params.memoryNodeIds ?? [],
    costUsd: params.costUsd ?? 0, status: 'DIRTY', vcsRevisionId: null,
    createdAt: params.createdAt ?? new Date().toISOString(),
  };
}
