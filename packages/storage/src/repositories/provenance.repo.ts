/**
 * @fileoverview Repository for line- and AST-anchored code provenance spans
 * (`provenance_spans`) and project-wide model attribution summaries.
 */

import type {
  AuthorType,
  ProvenanceSpanRecord,
  ProvenanceStatus,
  ProviderId,
} from '../../../shared-types/src/index.ts';
import type { MatrixDatabase } from '../connection.ts';
import {
  FILE_PATH_MATCH_SQL,
  INSERT_PROVENANCE_SPAN_SQL,
  backfillTurnSpansInTx,
  runInsertSpan,
  summarizeDedupedModelAttribution,
  type ActiveAttributionRow,
  type TurnSpanMetadataPatch,
} from './provenance-batch.helper.ts';

export type { TurnSpanMetadataPatch };

/** Aggregated active code line count and spend attributed per model and author type. */
export interface ModelAttributionSummary {
  modelId: string;
  authorType: AuthorType;
  totalLines: number;
  totalCostUsd: number;
}

type SqlRow = Record<string, unknown>;

function mapSpanRow(row: SqlRow): ProvenanceSpanRecord {
  const hashesRaw = (row.line_content_hashes as string | null) ?? '[]';
  const memoryRaw = (row.memory_node_ids as string | null) ?? '[]';
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    conversationNodeId: String(row.conversation_node_id),
    turnId: String(row.turn_id),
    filePath: String(row.file_path),
    startLine: Number(row.start_line),
    endLine: Number(row.end_line),
    astSymbolPath: (row.ast_symbol_path as string | null) ?? null,
    lineContentHashes: JSON.parse(hashesRaw) as string[],
    authorType: row.author_type as AuthorType,
    provider: (row.provider as ProviderId | null) ?? null,
    requestedModelId: (row.requested_model_id as string | null) ?? null,
    modelId: (row.model_id as string | null) ?? null,
    upstreamProvider: (row.upstream_provider as string | null) ?? null,
    apiKeyId: (row.api_key_id as string | null) ?? null,
    memoryNodeIds: JSON.parse(memoryRaw) as string[],
    costUsd: Number(row.cost_usd),
    status: row.status as ProvenanceStatus,
    vcsRevisionId: (row.vcs_revision_id as string | null) ?? null,
    createdAt: String(row.created_at),
  };
}

/** Persistence and analytics repository for the `provenance_spans` table. */
export class ProvenanceRepository {
  readonly #db: MatrixDatabase;

  constructor(db: MatrixDatabase) {
    this.#db = db;
  }

  /** Inserts a line- and AST-anchored code provenance span. */
  insertSpan(span: ProvenanceSpanRecord): void {
    runInsertSpan(this.#db.raw.prepare(INSERT_PROVENANCE_SPAN_SQL), span);
  }

  /** Atomically replaces all spans matching `(projectId, filePath)` inside a transaction. */
  replaceFileSpans(projectId: string, filePath: string, nextSpans: ProvenanceSpanRecord[]): void {
    this.#db.transaction(() => {
      this.#db.raw
        .prepare(`DELETE FROM provenance_spans WHERE project_id = ? AND ${FILE_PATH_MATCH_SQL}`)
        .run(projectId, filePath);
      if (nextSpans.length === 0) return;
      const insertStmt = this.#db.raw.prepare(INSERT_PROVENANCE_SPAN_SQL);
      for (const span of nextSpans) runInsertSpan(insertStmt, span);
    });
  }

  /** Atomically renames `file_path` for active (`DIRTY`/`COMMITTED`) spans matching `oldPath`. */
  renameFileSpans(projectId: string, oldPath: string, newPath: string): number {
    return this.#db.transaction(() => {
      const res = this.#db.raw
        .prepare(
          `UPDATE provenance_spans SET file_path = ?
           WHERE project_id = ? AND ${FILE_PATH_MATCH_SQL} AND status IN ('DIRTY', 'COMMITTED')`,
        )
        .run(newPath, projectId, oldPath);
      return Number(res.changes);
    });
  }

  /** Transitions active `DIRTY` spans at `(projectId, filePath)` to `OVERWRITTEN`. */
  markFileSpansDeleted(projectId: string, filePath: string): number {
    const res = this.#db.raw
      .prepare(
        `UPDATE provenance_spans SET status = 'OVERWRITTEN'
         WHERE project_id = ? AND ${FILE_PATH_MATCH_SQL} AND status = 'DIRTY'`,
      )
      .run(projectId, filePath);
    return Number(res.changes);
  }

  /** Proportionally backfills cost by line count and updates model/upstream on active turn spans. */
  backfillTurnSpanMetadata(turnId: string, patch: TurnSpanMetadataPatch): number {
    return this.#db.transaction(() => backfillTurnSpansInTx(this.#db, turnId, patch));
  }

  /** Queries provenance spans for a single file (case-insensitively on `win32`). */
  getFileSpans(projectId: string, filePath: string, includeInactive = false): ProvenanceSpanRecord[] {
    const statusClause = includeInactive ? '' : `AND status IN ('DIRTY', 'COMMITTED')`;
    const rows = this.#db.raw
      .prepare(
        `SELECT * FROM provenance_spans
         WHERE project_id = ? AND ${FILE_PATH_MATCH_SQL} ${statusClause}
         ORDER BY start_line ASC, created_at ASC, id ASC`,
      )
      .all(projectId, filePath) as SqlRow[];
    return rows.map(mapSpanRow);
  }

  /** Lists all provenance spans recorded for a project across all files and statuses. */
  listProjectSpans(projectId: string): ProvenanceSpanRecord[] {
    const rows = this.#db.raw
      .prepare(`SELECT * FROM provenance_spans WHERE project_id = ? ORDER BY file_path ASC, start_line ASC, id ASC`)
      .all(projectId) as SqlRow[];
    return rows.map(mapSpanRow);
  }

  /** Updates the lifecycle status (and optional VCS revision ID) of a provenance span. */
  updateSpanStatus(spanId: string, status: ProvenanceStatus, vcsRevisionId?: string | null): void {
    if (vcsRevisionId !== undefined) {
      this.#db.raw
        .prepare('UPDATE provenance_spans SET status = ?, vcs_revision_id = ? WHERE id = ?')
        .run(status, vcsRevisionId, spanId);
      return;
    }
    this.#db.raw.prepare('UPDATE provenance_spans SET status = ? WHERE id = ?').run(status, spanId);
  }

  /** Summarizes deduplicated active attributed lines and USD cost grouped by model and author. */
  getModelAttributionSummary(projectId: string): ModelAttributionSummary[] {
    const rows = this.#db.raw
      .prepare(
        `SELECT file_path, start_line, end_line, COALESCE(model_id, 'human') AS model_id,
                author_type, cost_usd
         FROM provenance_spans
         WHERE project_id = ? AND status IN ('DIRTY', 'COMMITTED')
         ORDER BY file_path ASC, created_at ASC, id ASC`,
      )
      .all(projectId) as unknown as ActiveAttributionRow[];
    return summarizeDedupedModelAttribution(rows);
  }
}
