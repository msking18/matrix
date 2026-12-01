/**
 * @fileoverview Pure SQLite helpers for turn inspection, checkpoint rollback truncation,
 * and provenance span reversion on conversation nodes.
 */

import type { MatrixDatabase } from '../connection.ts';

/** Minimal turn metadata needed to inspect and re-hydrate a turn before revert/edit. */
export interface RevertableTurnRecord {
  id: string;
  turnIndex: number;
  role: string;
  content: string;
  checkpointId: string | null;
  attachmentsJson: string;
  skillsJson: string;
  mcpToolsJson: string;
}

/** Lightweight turn summary ordered from newest to oldest for rollback/revert loops. */
export interface TurnRevertSummary {
  id: string;
  turnIndex: number;
  role: string;
  checkpointId: string | null;
}

type SqlRow = Record<string, unknown>;

/** Fetches a single turn belonging to `nodeId` by `turnId`, or `null` if not found. */
export function getNodeTurnById(
  db: MatrixDatabase,
  nodeId: string,
  turnId: string,
): RevertableTurnRecord | null {
  const row = db.raw.prepare(`
    SELECT id, turn_index, role, content, checkpoint_id, attachments_json, skills_json, mcp_tools_json
    FROM node_turns
    WHERE conversation_node_id = ? AND id = ?
  `).get(nodeId, turnId) as SqlRow | undefined;

  if (!row) return null;
  return {
    id: String(row.id),
    turnIndex: Number(row.turn_index),
    role: String(row.role),
    content: String(row.content),
    checkpointId: (row.checkpoint_id as string | null) ?? null,
    attachmentsJson: String(row.attachments_json ?? '[]'),
    skillsJson: String(row.skills_json ?? '[]'),
    mcpToolsJson: String(row.mcp_tools_json ?? '[]'),
  };
}

/** Lists turns at or after `fromTurnIndex` for `nodeId`, ordered descending by `turn_index`. */
export function listTurnsFromIndex(
  db: MatrixDatabase,
  nodeId: string,
  fromTurnIndex: number,
): TurnRevertSummary[] {
  const rows = db.raw.prepare(`
    SELECT id, turn_index, role, checkpoint_id
    FROM node_turns
    WHERE conversation_node_id = ? AND turn_index >= ?
    ORDER BY turn_index DESC, id DESC
  `).all(nodeId, fromTurnIndex) as SqlRow[];

  return rows.map((row) => ({
    id: String(row.id),
    turnIndex: Number(row.turn_index),
    role: String(row.role),
    checkpointId: (row.checkpoint_id as string | null) ?? null,
  }));
}

/**
 * Transactionally deletes all turns for `nodeId` with `turn_index >= fromTurnIndex`
 * (cascading `node_turn_events`) and returns the number of deleted turns.
 */
export function deleteTurnsFromIndex(
  db: MatrixDatabase,
  nodeId: string,
  fromTurnIndex: number,
): number {
  return db.transaction(() => {
    const res = db.raw.prepare(`
      DELETE FROM node_turns
      WHERE conversation_node_id = ? AND turn_index >= ?
    `).run(nodeId, fromTurnIndex);
    return Number(res.changes);
  });
}

/** Marks all `provenance_spans` matching `nodeId` and `turnIds` as `status = 'REVERTED'`. */
export function markProvenanceRevertedByTurnIds(
  db: MatrixDatabase,
  nodeId: string,
  turnIds: string[],
): number {
  const uniqueIds = [...new Set(turnIds.filter((id) => id.length > 0))];
  if (uniqueIds.length === 0) return 0;
  const placeholders = uniqueIds.map(() => '?').join(', ');
  const res = db.raw.prepare(`
    UPDATE provenance_spans
    SET status = 'REVERTED'
    WHERE conversation_node_id = ? AND turn_id IN (${placeholders})
  `).run(nodeId, ...uniqueIds);
  return Number(res.changes);
}
