/**
 * @fileoverview Repository for rich conversation node turns and streaming execution
 * events (`node_turns` and `node_turn_events` tables).
 */
import { randomUUID } from 'node:crypto';
import type { MatrixDatabase } from '../connection.ts';
import {
  INSERT_EVENT_SQL,
  INSERT_TURN_SQL,
  buildOutcomeUpdate,
  buildTurnRecord,
  eventParams,
  hydrateTurnsWithEvents,
  mapEventRow,
  turnParams,
  type SqlRow,
} from './turns-mapper.helper.ts';

/** Event discriminator for persisted turn execution telemetry. */
export type TurnEventKind =
  | 'thought_delta' | 'tool_start' | 'tool_diff' | 'tool_result' | 'assistant_delta' | 'status';

/** Attached file, skill, MCP, or auto-context metadata captured on a turn. */
export interface TurnAttachmentMeta {
  kind: 'file' | 'folder' | 'skill' | 'mcp' | 'auto';
  name: string;
  path?: string; sizeBytes?: number; mimeType?: string;
}

/** Persisted streaming execution event belonging to a single turn. */
export type PersistedTurnEvent = { id: string; turnId: string; seq: number; eventType: TurnEventKind; toolName?: string; payload: Record<string, unknown>; createdAt: string };

/** Persisted conversation turn with optional hydrated execution events. */
export interface PersistedNodeTurn {
  id: string; projectId: string; conversationNodeId: string;
  turnIndex: number; role: 'user' | 'assistant' | 'system'; status: string;
  provider: string; modelId: string; content: string; reasoningText?: string;
  attachments: TurnAttachmentMeta[]; skills: string[]; mcpTools: string[];
  checkpointId?: string; inputTokens?: number; outputTokens?: number; inputCostUsd?: number; outputCostUsd?: number;
  costUsd: number; totalTokens: number; createdAt: string; completedAt?: string; events?: PersistedTurnEvent[];
}

/** Input payload for creating a new persisted turn. */
export type CreateTurnInput = Omit<
  PersistedNodeTurn,
  'id' | 'turnIndex' | 'status' | 'content' | 'attachments' | 'skills' | 'mcpTools' | 'costUsd' | 'totalTokens' | 'createdAt' | 'events'
> & Partial<Pick<
  PersistedNodeTurn,
  'id' | 'turnIndex' | 'status' | 'content' | 'attachments' | 'skills' | 'mcpTools' | 'costUsd' | 'totalTokens' | 'createdAt'
>>;

/** Partial outcome fields applied to an in-flight or completed turn. */
export type UpdateTurnOutcomeInput = Partial<Pick<
  PersistedNodeTurn, 'status' | 'provider' | 'modelId' | 'content' | 'inputTokens' | 'outputTokens' | 'inputCostUsd' | 'outputCostUsd' | 'costUsd' | 'totalTokens'
>> & { reasoningText?: string | null; checkpointId?: string | null; completedAt?: string | null };

/** Input payload for appending a streaming execution event to a turn. */
export type AppendTurnEventInput = Omit<PersistedTurnEvent, 'id' | 'createdAt'> & { id?: string; createdAt?: string };

/** Persistence repository for `node_turns` transcripts and `node_turn_events`. */
export class TurnsRepository {
  readonly #db: MatrixDatabase;
  constructor(db: MatrixDatabase) { this.#db = db; }

  /** Returns the next sequential 0-based turn index for a conversation node. */
  nextTurnIndex(nodeId: string): number {
    const row = this.#db.raw
      .prepare('SELECT COALESCE(MAX(turn_index), -1) AS max_idx FROM node_turns WHERE conversation_node_id = ?')
      .get(nodeId) as { max_idx: number };
    return Number(row.max_idx) + 1;
  }

  /** Creates and persists a new conversation turn record. */
  createTurn(input: CreateTurnInput): PersistedNodeTurn {
    return this.#db.transaction(() => {
      const turn = buildTurnRecord(input, input.turnIndex ?? this.nextTurnIndex(input.conversationNodeId));
      this.#db.raw.prepare(INSERT_TURN_SQL).run(...turnParams(turn));
      return turn;
    });
  }

  /** Patches status, content, reasoning, checkpoint, or cost/token outcome fields on a turn. */
  updateTurnOutcome(turnId: string, patch: UpdateTurnOutcomeInput): void {
    const update = buildOutcomeUpdate(turnId, patch);
    if (!update) return;
    this.#db.raw.prepare(update.sql).run(...update.params);
  }

  /** Appends a single execution telemetry event to a turn. */
  appendEvent(input: AppendTurnEventInput): PersistedTurnEvent {
    const event: PersistedTurnEvent = {
      id: input.id ?? randomUUID(), turnId: input.turnId, seq: input.seq, eventType: input.eventType,
      ...(input.toolName !== undefined ? { toolName: input.toolName } : {}),
      payload: input.payload, createdAt: input.createdAt ?? new Date().toISOString(),
    };
    this.#db.raw.prepare(INSERT_EVENT_SQL).run(...eventParams(event));
    return event;
  }

  /** Lists all execution events belonging to a turn ordered by sequence. */
  listEventsByTurn(turnId: string): PersistedTurnEvent[] {
    return (this.#db.raw
      .prepare('SELECT * FROM node_turn_events WHERE turn_id = ? ORDER BY seq ASC, created_at ASC, id ASC')
      .all(turnId) as SqlRow[]).map(mapEventRow);
  }

  /** Lists all turns for a conversation node chronologically with hydrated `events`. */
  listNodeTranscript(nodeId: string, opts?: { skipConsolidatedDeltas?: boolean }): PersistedNodeTurn[] {
    const turnRows = this.#db.raw
      .prepare('SELECT * FROM node_turns WHERE conversation_node_id = ? ORDER BY turn_index ASC, created_at ASC, id ASC')
      .all(nodeId) as SqlRow[];
    if (turnRows.length === 0) return [];
    const sql = opts?.skipConsolidatedDeltas
      ? `SELECT e.* FROM node_turn_events e INNER JOIN node_turns t ON t.id = e.turn_id
         WHERE t.conversation_node_id = ?
           AND NOT (t.status != 'STREAMING' AND (
             (e.event_type = 'thought_delta' AND length(COALESCE(t.reasoning_text, '')) > 0) OR
             (e.event_type = 'assistant_delta' AND length(COALESCE(t.content, '')) > 0)
           ))
         ORDER BY e.turn_id ASC, e.seq ASC, e.created_at ASC, e.id ASC`
      : `SELECT e.* FROM node_turn_events e INNER JOIN node_turns t ON t.id = e.turn_id
         WHERE t.conversation_node_id = ? ORDER BY e.turn_id ASC, e.seq ASC, e.created_at ASC, e.id ASC`;
    const eventRows = this.#db.raw.prepare(sql).all(nodeId) as SqlRow[];
    return hydrateTurnsWithEvents(turnRows, eventRows);
  }

  /** Transactionally inserts a batch of turns and their nested events (used for Quick Chat promotion). */
  insertBatch(turns: Array<PersistedNodeTurn>): void {
    if (turns.length === 0) return;
    this.#db.transaction(() => {
      const turnStmt = this.#db.raw.prepare(INSERT_TURN_SQL);
      const eventStmt = this.#db.raw.prepare(INSERT_EVENT_SQL);
      for (const turn of turns) {
        turnStmt.run(...turnParams(turn));
        for (const evt of turn.events ?? []) eventStmt.run(...eventParams(evt, turn.id));
      }
    });
  }
}
