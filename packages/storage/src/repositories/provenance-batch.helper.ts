/**
 * @fileoverview Shared SQL statements, transactional turn-metadata backfill, and
 * interval-deduplicated attribution rollup for `ProvenanceRepository`.
 */

import type { AuthorType, ProvenanceSpanRecord } from '../../../shared-types/src/index.ts';
import type { MatrixDatabase } from '../connection.ts';

/** Patch applied retroactively to active provenance spans belonging to a turn. */
export interface TurnSpanMetadataPatch {
  totalCostUsd?: number; resolvedModelId?: string; upstreamProvider?: string | null;
}

/** Row projection used to compute deduplicated project-wide model attribution. */
export interface ActiveAttributionRow {
  file_path: string; start_line: number; end_line: number;
  model_id: string; author_type: AuthorType; cost_usd: number;
}

export const FILE_PATH_MATCH_SQL = process.platform === 'win32' ? 'LOWER(file_path) = LOWER(?)' : 'file_path = ?';

export const INSERT_PROVENANCE_SPAN_SQL =
  `INSERT INTO provenance_spans (id, project_id, conversation_node_id, turn_id, ` +
  `file_path, start_line, end_line, ast_symbol_path, line_content_hashes, author_type, provider, ` +
  `requested_model_id, model_id, upstream_provider, api_key_id, memory_node_ids, cost_usd, status, ` +
  `vcs_revision_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const roundUsd = (v: number): number => Math.round(v * 1e10) / 1e10;

/** Executes an already-prepared `INSERT_PROVENANCE_SPAN_SQL` statement for `span`. */
export function runInsertSpan(
  stmt: { run(...params: Array<string | number | null>): unknown },
  span: ProvenanceSpanRecord,
): void {
  stmt.run(
    span.id, span.projectId, span.conversationNodeId, span.turnId,
    span.filePath, span.startLine, span.endLine, span.astSymbolPath ?? null,
    JSON.stringify(span.lineContentHashes), span.authorType, span.provider ?? null,
    span.requestedModelId ?? null, span.modelId ?? null, span.upstreamProvider ?? null,
    span.apiKeyId ?? null, JSON.stringify(span.memoryNodeIds), span.costUsd,
    span.status, span.vcsRevisionId ?? null, span.createdAt,
  );
}

/** Proportionally backfills cost, resolved model, and upstream provider for active turn spans. */
export function backfillTurnSpansInTx(db: MatrixDatabase, turnId: string, patch: TurnSpanMetadataPatch): number {
  const [hasCost, hasModel, hasUp] = [patch.totalCostUsd !== undefined, patch.resolvedModelId !== undefined, patch.upstreamProvider !== undefined];
  if (!hasCost && !hasModel && !hasUp) return 0;
  const rows = db.raw
    .prepare(`SELECT id, start_line, end_line FROM provenance_spans WHERE turn_id = ? AND status IN ('DIRTY', 'COMMITTED')`)
    .all(turnId) as Array<{ id: string; start_line: number; end_line: number }>;
  if (rows.length === 0) return 0;
  const counts = rows.map((r) => Math.max(1, Number(r.end_line) - Number(r.start_line) + 1));
  const totalLines = counts.reduce((acc, n) => acc + n, 0);
  const cols = [...(hasCost ? ['cost_usd = ?'] : []), ...(hasModel ? ['model_id = ?'] : []), ...(hasUp ? ['upstream_provider = ?'] : [])];
  const stmt = db.raw.prepare(`UPDATE provenance_spans SET ${cols.join(', ')} WHERE id = ?`);
  let updated = 0;
  for (let i = 0; i < rows.length; i++) {
    const args: Array<string | number | null> = [];
    if (hasCost) args.push(roundUsd((patch.totalCostUsd ?? 0) * (counts[i]! / totalLines)));
    if (hasModel) args.push(patch.resolvedModelId!);
    if (hasUp) args.push(patch.upstreamProvider ?? null);
    args.push(String(rows[i]!.id));
    updated += Number(stmt.run(...args).changes);
  }
  return updated;
}

function claimUncovered(start: number, end: number, claimed: Array<[number, number]>): number {
  let [cur, count] = [start, 0];
  for (const [cs, ce] of claimed) {
    if (ce < cur) continue;
    if (cs > end) break;
    if (cs > cur) count += cs - cur;
    cur = Math.max(cur, ce + 1);
    if (cur > end) break;
  }
  if (cur <= end) count += end - cur + 1;
  if (count === 0) return 0;
  let [s, e, inserted] = [start, end, false];
  const next: Array<[number, number]> = [];
  for (const [cs, ce] of claimed) {
    if (ce + 1 < s) next.push([cs, ce]);
    else if (cs - 1 > e) { if (!inserted) { next.push([s, e]); inserted = true; } next.push([cs, ce]); }
    else { s = Math.min(s, cs); e = Math.max(e, ce); }
  }
  if (!inserted) next.push([s, e]);
  claimed.splice(0, claimed.length, ...next);
  return count;
}

/** Deduplicates overlapping active line ranges per file (newest wins) and groups by model/author. */
export function summarizeDedupedModelAttribution(
  rows: ActiveAttributionRow[],
): Array<{ modelId: string; authorType: AuthorType; totalLines: number; totalCostUsd: number }> {
  const byFile = new Map<string, ActiveAttributionRow[]>();
  for (const row of rows) {
    const norm = String(row.file_path).trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
    const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
    const list = byFile.get(key) ?? [];
    list.push(row);
    byFile.set(key, list);
  }
  const buckets = new Map<string, { modelId: string; authorType: AuthorType; totalLines: number; totalCostUsd: number }>();
  for (const fileRows of byFile.values()) {
    const claimed: Array<[number, number]> = [];
    for (let i = fileRows.length - 1; i >= 0; i--) {
      const r = fileRows[i]!;
      const owned = Number(r.end_line) >= Number(r.start_line) ? claimUncovered(Number(r.start_line), Number(r.end_line), claimed) : 0;
      const modelId = String(r.model_id);
      const bKey = `${modelId}::${r.author_type}`;
      const b = buckets.get(bKey) ?? { modelId, authorType: r.author_type, totalLines: 0, totalCostUsd: 0 };
      b.totalLines += owned; b.totalCostUsd += Number(r.cost_usd);
      buckets.set(bKey, b);
    }
  }
  return [...buckets.values()].map((b) => ({ ...b, totalCostUsd: roundUsd(b.totalCostUsd) }))
    .sort((a, b) => b.totalLines - a.totalLines || a.modelId.localeCompare(b.modelId));
}
