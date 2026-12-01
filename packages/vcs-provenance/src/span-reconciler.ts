/**
 * @fileoverview Line-hash and AST-aware provenance span reconciler that preserves
 * LLM attribution across vertical line shifts and partial edits (F-10 & ADR D3).
 */

import { randomUUID } from 'node:crypto';
import type { AuthorType, ProvenanceSpanRecord, ProviderId } from '../../shared-types/src/index.ts';
import type { AstSymbolRange } from './vcs-types.ts';
import { computeLineContentHash, extractAstSymbols, findEnclosingSymbol } from './ast-line-tracker.ts';
import { findContiguousMatch, findUnclaimedGaps, groupSurvivingRuns } from './span-matcher.helper.ts';

/** Author metadata applied to newly inserted or modified lines during reconciliation. */
export interface EditAuthorAttribution {
  projectId?: string;
  conversationNodeId?: string;
  turnId?: string;
  filePath?: string;
  authorType: AuthorType;
  provider?: ProviderId | null;
  requestedModelId?: string | null;
  modelId?: string | null;
  upstreamProvider?: string | null;
  apiKeyId?: string | null;
  memoryNodeIds?: string[];
  costUsd?: number;
}

function toUpdatedSpan(
  base: ProvenanceSpanRecord, startIdx: number, endIdx: number, hashes: string[],
  symbols: AstSymbolRange[], id = base.id, costUsd = base.costUsd,
): ProvenanceSpanRecord {
  const [startLine, endLine] = [startIdx + 1, endIdx + 1];
  return {
    ...base, id, startLine, endLine, lineContentHashes: hashes, costUsd,
    astSymbolPath: findEnclosingSymbol(symbols, startLine, endLine) ?? base.astSymbolPath ?? null,
  };
}

function buildOverwrittenSlices(span: ProvenanceSpanRecord, surviving: Set<number>): ProvenanceSpanRecord[] {
  const total = Math.max(1, span.lineContentHashes.length);
  const out: ProvenanceSpanRecord[] = [];
  for (let i = 0, start = -1; i <= span.lineContentHashes.length; i++) {
    const lost = i < span.lineContentHashes.length && !surviving.has(i);
    if (lost && start === -1) start = i;
    else if (!lost && start !== -1) {
      out.push({
        ...span, id: `${span.id}-overwritten-${start}-${randomUUID().slice(0, 8)}`, status: 'OVERWRITTEN',
        startLine: span.startLine + start, endLine: span.startLine + i - 1,
        lineContentHashes: span.lineContentHashes.slice(start, i), costUsd: span.costUsd * ((i - start) / total),
      });
      start = -1;
    }
  }
  return out;
}

/** Reconciles existing provenance spans against edited file contents, preserving attribution and marking overwritten spans. */
export function reconcileSpansAfterFileEdit(
  existingSpans: ProvenanceSpanRecord[],
  newFileContent: string,
  editAuthor?: EditAuthorAttribution,
): ProvenanceSpanRecord[] {
  const newLines = newFileContent === '' ? [] : newFileContent.split(/\r?\n/);
  const newHashes = newLines.map(computeLineContentHash);
  const claimed = new Array<boolean>(newLines.length).fill(false);
  const historical = existingSpans.filter((s) => s.status === 'OVERWRITTEN' || s.status === 'REVERTED');
  const active = existingSpans
    .map((span, index) => ({ span, index }))
    .filter((entry) => entry.span.status === 'DIRTY' || entry.span.status === 'COMMITTED')
    .sort((a, b) => b.span.createdAt.localeCompare(a.span.createdAt) || b.index - a.index)
    .map((entry) => entry.span);

  const activeRef = active[0];
  const resolvedFilePath = editAuthor?.filePath ?? activeRef?.filePath ?? '';
  const symbols = extractAstSymbols(newFileContent, resolvedFilePath || undefined);

  const reconciled: ProvenanceSpanRecord[] = [];
  const overwritten: ProvenanceSpanRecord[] = [];
  const unmatched: ProvenanceSpanRecord[] = [];

  for (const span of active) {
    const idx = findContiguousMatch(span.lineContentHashes, newHashes, claimed, span.startLine - 1);
    if (idx !== -1) {
      for (let k = 0; k < span.lineContentHashes.length; k++) claimed[idx + k] = true;
      reconciled.push(toUpdatedSpan(span, idx, idx + span.lineContentHashes.length - 1, span.lineContentHashes, symbols));
    } else unmatched.push(span);
  }

  for (const span of unmatched) {
    const runs = groupSurvivingRuns(span.lineContentHashes, newHashes, newLines, claimed);
    if (runs.length === 0) { overwritten.push({ ...span, status: 'OVERWRITTEN' }); continue; }
    const total = Math.max(1, span.lineContentHashes.length);
    const surviving = new Set<number>();
    runs.forEach((run, idx) => {
      for (let p = run.startNewIdx; p <= run.endNewIdx; p++) claimed[p] = true;
      for (const si of run.spanIndices) surviving.add(si);
      const id = idx === 0 ? span.id : `${span.id}-part-${idx}-${randomUUID().slice(0, 8)}`;
      reconciled.push(toUpdatedSpan(span, run.startNewIdx, run.endNewIdx, run.hashes, symbols, id, span.costUsd * (run.hashes.length / total)));
    });
    if (surviving.size < span.lineContentHashes.length) overwritten.push(...buildOverwrittenSlices(span, surviving));
  }

  const gaps = findUnclaimedGaps(newLines, claimed);
  const totalNew = gaps.reduce((s, g) => s + (g.end - g.start + 1), 0);
  const now = new Date().toISOString();
  const editTurnId = editAuthor?.turnId ?? `edit-${randomUUID()}`;
  for (const g of gaps) {
    const startLine = g.start + 1;
    const endLine = g.end + 1;
    reconciled.push({
      id: `span-${randomUUID()}`,
      projectId: editAuthor?.projectId ?? activeRef?.projectId ?? 'unknown-project',
      conversationNodeId: editAuthor?.conversationNodeId ?? activeRef?.conversationNodeId ?? 'human-edit',
      turnId: editTurnId,
      filePath: resolvedFilePath,
      startLine,
      endLine,
      astSymbolPath: findEnclosingSymbol(symbols, startLine, endLine),
      lineContentHashes: newHashes.slice(g.start, g.end + 1),
      authorType: editAuthor?.authorType ?? 'HUMAN',
      provider: editAuthor?.provider ?? null,
      requestedModelId: editAuthor?.requestedModelId ?? null,
      modelId: editAuthor?.modelId ?? null,
      upstreamProvider: editAuthor?.upstreamProvider ?? null,
      apiKeyId: editAuthor?.apiKeyId ?? null,
      memoryNodeIds: editAuthor?.memoryNodeIds ? [...editAuthor.memoryNodeIds] : [],
      costUsd: totalNew > 0 ? (editAuthor?.costUsd ?? 0) * ((g.end - g.start + 1) / totalNew) : 0,
      status: 'DIRTY',
      vcsRevisionId: null,
      createdAt: now,
    });
  }

  reconciled.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  return [...reconciled, ...overwritten, ...historical];
}
