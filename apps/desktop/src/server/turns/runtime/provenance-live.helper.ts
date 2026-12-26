/**
 * @fileoverview Per-file provenance mutex and live tool-event provenance reconciliation
 * (human-drift preservation, AST symbol tagging, moves, and deletes).
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ProvenanceSpanRecord, ProviderId } from '../../../../../../packages/shared-types/src/index.ts';
import type { ProvenanceRepository } from '../../../../../../packages/storage/src/index.ts';
import {
  computeLineContentHash,
  extractAstSymbols,
  findEnclosingSymbol,
  normalizeProvenancePath,
  provenancePathKey,
  reconcileSpansAfterFileEdit,
  type EditAuthorAttribution,
} from '../../../../../../packages/vcs-provenance/src/index.ts';
import type { ToolProvEvent } from '../tools/tool-snapshot.helper.ts';

export type { ToolProvEvent };

/** Minimal tool execution context required for live provenance updates. */
export interface LiveProvContext {
  workspaceDir?: string; projectId?: string; nodeId?: string; turnId?: string;
  provider?: ProviderId | null; modelId?: string | null; upstreamProvider?: string | null;
  apiKeyId?: string | null; memoryNodeIds?: string[]; provRepo?: ProvenanceRepository;
}

const fileLocks = new Map<string, Promise<unknown>>();

/** Serializes concurrent provenance mutations targeting the same normalized workspace file. */
export async function withFileProvenanceLock<T>(
  wsDir: string,
  relPath: string,
  fn: () => Promise<T> | T,
): Promise<T> {
  const normRoot = process.platform === 'win32' ? resolve(wsDir).toLowerCase() : resolve(wsDir);
  const key = `${normRoot}::${provenancePathKey(normalizeProvenancePath(wsDir, relPath))}`;
  const prev = fileLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const tail = prev.then(() => gate, () => gate);
  fileLocks.set(key, tail);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (fileLocks.get(key) === tail) fileLocks.delete(key);
  }
}

/** Returns true when `text` has drifted from `activeSpans` (hash mismatch, line shift, or uncovered non-empty lines). */
export function hasSpansDrifted(activeSpans: ProvenanceSpanRecord[], text: string): boolean {
  const lines = text === '' ? [] : text.split(/\r?\n/);
  if (activeSpans.length === 0) return lines.some((l) => l.trim().length > 0);
  const hashes = lines.map(computeLineContentHash);
  const covered = new Array<boolean>(lines.length).fill(false);
  for (const s of activeSpans) {
    if (s.startLine < 1 || s.endLine > hashes.length || s.endLine < s.startLine) return true;
    const expectedLen = s.endLine - s.startLine + 1;
    if (s.lineContentHashes.length !== expectedLen) return true;
    for (let i = 0; i < expectedLen; i++) {
      const idx = s.startLine - 1 + i;
      if (hashes[idx] !== s.lineContentHashes[i]) return true;
      covered[idx] = true;
    }
  }
  return lines.some((l, i) => l.trim().length > 0 && !covered[i]);
}

/** Reconciles spans against `nextText` and guarantees language-aware AST symbols are populated on active spans. */
export function reconcileWithAst(
  existing: ProvenanceSpanRecord[],
  nextText: string,
  normPath: string,
  author: EditAuthorAttribution,
): ProvenanceSpanRecord[] {
  const reconciled = reconcileSpansAfterFileEdit(existing, nextText, { ...author, filePath: normPath });
  const symbols = extractAstSymbols(nextText, normPath);
  if (symbols.length === 0) return reconciled;
  const lines = nextText === '' ? [] : nextText.split(/\r?\n/);
  return reconciled.map((span) => {
    if (span.status !== 'DIRTY' && span.status !== 'COMMITTED') return span;
    let sym = findEnclosingSymbol(symbols, span.startLine, span.endLine);
    if (sym === null) {
      let s = span.startLine, e = span.endLine;
      while (s < e && !(lines[s - 1] ?? '').trim()) s++;
      while (e > s && !(lines[e - 1] ?? '').trim()) e--;
      sym = findEnclosingSymbol(symbols, s, e);
    }
    return sym !== null && sym !== span.astSymbolPath ? { ...span, astSymbolPath: sym } : span;
  });
}

const EMPTY_HASH = computeLineContentHash('');

function tryAdoptMovedSpans(
  provRepo: ProvenanceRepository, projectId: string, workspaceDir: string, normPath: string, prevText: string,
): boolean {
  const prevLines = prevText === '' ? [] : prevText.split(/\r?\n/).map(computeLineContentHash);
  const nonEmpty = prevLines.filter((h) => h !== EMPTY_HASH);
  const prevSet = new Set(nonEmpty.length > 0 ? nonEmpty : prevLines);
  if (prevSet.size === 0) return false;
  const byFile = new Map<string, ProvenanceSpanRecord[]>();
  for (const s of provRepo.listProjectSpans(projectId)) {
    if ((s.status !== 'DIRTY' && s.status !== 'COMMITTED') || s.filePath === normPath || s.filePath.startsWith('@ext/')) continue;
    const list = byFile.get(s.filePath) ?? []; list.push(s); byFile.set(s.filePath, list);
  }
  let bestRel: string | null = null, bestScore = 0;
  for (const [rel, spans] of byFile) {
    if (existsSync(join(workspaceDir, rel))) continue;
    const hashes = new Set<string>();
    for (const s of spans) for (const h of s.lineContentHashes) if (h !== EMPTY_HASH) hashes.add(h);
    if (hashes.size === 0) continue;
    let inter = 0;
    for (const h of hashes) if (prevSet.has(h)) inter++;
    const sim = inter / Math.min(hashes.size, prevSet.size);
    if (sim >= 0.6 && sim > bestScore) { bestScore = sim; bestRel = rel; }
  }
  if (!bestRel) return false;
  provRepo.renameFileSpans(projectId, bestRel, normPath);
  return true;
}

/** Applies a live tool provenance event (`edit`, `move`, or `delete`) to `ctx.provRepo`. */
export function applyToolProvEvent(ctx: LiveProvContext, provEvent: ToolProvEvent): void {
  if (!ctx.provRepo || !ctx.projectId || !ctx.nodeId || !ctx.workspaceDir) return;
  const { provRepo, projectId, nodeId, workspaceDir } = ctx;
  if (provEvent.kind === 'move') {
    const normSrc = normalizeProvenancePath(workspaceDir, provEvent.sourcePath ?? provEvent.relPath);
    const normDst = normalizeProvenancePath(workspaceDir, provEvent.destPath ?? provEvent.relPath);
    if (normSrc && normDst && normSrc !== normDst) provRepo.renameFileSpans(projectId, normSrc, normDst);
    return;
  }
  if (provEvent.kind === 'delete') {
    const normPath = normalizeProvenancePath(workspaceDir, provEvent.relPath);
    if (normPath) provRepo.markFileSpansDeleted(projectId, normPath);
    return;
  }
  const normPath = normalizeProvenancePath(workspaceDir, provEvent.relPath);
  if (!normPath) return;
  let existing = provRepo.getFileSpans(projectId, normPath, true);
  let active = existing.filter((s) => s.status === 'DIRTY' || s.status === 'COMMITTED');
  if (active.length === 0 && provEvent.existed && provEvent.prevText !== undefined && tryAdoptMovedSpans(provRepo, projectId, workspaceDir, normPath, provEvent.prevText)) {
    existing = provRepo.getFileSpans(projectId, normPath, true);
    active = existing.filter((s) => s.status === 'DIRTY' || s.status === 'COMMITTED');
  }
  let baseline = existing;
  if (provEvent.existed && provEvent.prevText !== undefined && hasSpansDrifted(active, provEvent.prevText)) {
    baseline = reconcileWithAst(existing, provEvent.prevText, normPath, {
      authorType: 'HUMAN', projectId,
      conversationNodeId: nodeId, turnId: 'human-edit', filePath: normPath, costUsd: 0,
    });
  }
  const nextText = provEvent.nextText ?? '';
  const reconciled = reconcileWithAst(baseline, nextText, normPath, {
    authorType: 'LLM', projectId, conversationNodeId: nodeId,
    turnId: ctx.turnId ?? 'turn-tool', filePath: normPath, provider: ctx.provider ?? null,
    requestedModelId: ctx.modelId ?? null, modelId: ctx.modelId ?? null,
    upstreamProvider: ctx.upstreamProvider ?? null, apiKeyId: ctx.apiKeyId ?? null,
    memoryNodeIds: ctx.memoryNodeIds ?? [], costUsd: 0,
  });
  provRepo.replaceFileSpans(projectId, normPath, reconciled);
}
