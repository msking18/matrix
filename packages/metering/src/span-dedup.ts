/**
 * @fileoverview Per-file active span line-ownership deduplication using `createdAt`
 * last-writer-wins precedence so overlapping spans are never double-counted.
 */

import type { ProvenanceSpanRecord } from '../../shared-types/src/index.ts';

/** Result of deduplicating active (`DIRTY`/`COMMITTED`) line ownership for a span. */
export interface DeduplicatedSpanLines {
  span: ProvenanceSpanRecord;
  ownedLines: number;
}

/** Backwards-compatible alias for per-span deduplicated file line ownership. */
export type DedupedFileOwnership = DeduplicatedSpanLines;

function normalizeSpanPath(filePath: string): string {
  const normalized = filePath.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function countUncoveredLines(start: number, end: number, claimed: Array<[number, number]>): number {
  let cur = start;
  let count = 0;
  for (const [cs, ce] of claimed) {
    if (ce < cur) continue;
    if (cs > end) break;
    if (cs > cur) count += cs - cur;
    cur = Math.max(cur, ce + 1);
    if (cur > end) break;
  }
  if (cur <= end) count += end - cur + 1;
  return count;
}

function mergeClaimedInterval(
  claimed: Array<[number, number]>,
  start: number,
  end: number,
): Array<[number, number]> {
  const next: Array<[number, number]> = [];
  let s = start;
  let e = end;
  let inserted = false;
  for (const [cs, ce] of claimed) {
    if (ce + 1 < s) {
      next.push([cs, ce]);
    } else if (cs - 1 > e) {
      if (!inserted) {
        next.push([s, e]);
        inserted = true;
      }
      next.push([cs, ce]);
    } else {
      s = Math.min(s, cs);
      e = Math.max(e, ce);
    }
  }
  if (!inserted) next.push([s, e]);
  return next;
}

/**
 * Deduplicates per-file line ownership across active (`DIRTY`/`COMMITTED`) spans
 * using `createdAt` last-writer-wins precedence, returning each span paired with its
 * non-overlapping `ownedLines` count.
 */
export function deduplicateActiveSpanLines(spans: ProvenanceSpanRecord[]): DeduplicatedSpanLines[] {
  const byFile = new Map<string, ProvenanceSpanRecord[]>();
  for (const span of spans) {
    if ((span.status !== 'DIRTY' && span.status !== 'COMMITTED') || span.endLine < span.startLine) continue;
    const key = normalizeSpanPath(span.filePath);
    let list = byFile.get(key);
    if (!list) {
      list = [];
      byFile.set(key, list);
    }
    list.push(span);
  }

  const results: DeduplicatedSpanLines[] = [];
  for (const fileSpans of byFile.values()) {
    const ordered = [...fileSpans].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    let claimed: Array<[number, number]> = [];
    for (let i = ordered.length - 1; i >= 0; i--) {
      const span = ordered[i]!;
      const ownedLines = countUncoveredLines(span.startLine, span.endLine, claimed);
      if (ownedLines > 0) claimed = mergeClaimedInterval(claimed, span.startLine, span.endLine);
      results.push({ span, ownedLines });
    }
  }
  return results;
}
