/**
 * @fileoverview SQL parameter serialization, JSON parsing, and row mapping helpers
 * for `TurnsRepository` (`node_turns` and `node_turn_events`).
 */

import { randomUUID } from 'node:crypto';
import type {
  CreateTurnInput, PersistedNodeTurn, PersistedTurnEvent,
  TurnAttachmentMeta, TurnEventKind, UpdateTurnOutcomeInput,
} from './turns.repo.ts';

export type SqlRow = Record<string, unknown>;
export type SqlVal = string | number | null;

export const INSERT_TURN_SQL = `INSERT INTO node_turns (id, project_id, conversation_node_id, turn_index, role, status, provider, model_id, content, reasoning_text, attachments_json, skills_json, mcp_tools_json, checkpoint_id, input_tokens, output_tokens, input_cost_usd, output_cost_usd, cost_usd, total_tokens, created_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
export const INSERT_EVENT_SQL = `INSERT INTO node_turn_events (id, turn_id, seq, event_type, tool_name, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`;

const OUTCOME_COLUMNS: Array<[keyof UpdateTurnOutcomeInput, string]> = [
  ['status', 'status'], ['provider', 'provider'], ['modelId', 'model_id'], ['content', 'content'],
  ['reasoningText', 'reasoning_text'], ['checkpointId', 'checkpoint_id'],
  ['inputTokens', 'input_tokens'], ['outputTokens', 'output_tokens'],
  ['inputCostUsd', 'input_cost_usd'], ['outputCostUsd', 'output_cost_usd'],
  ['costUsd', 'cost_usd'], ['totalTokens', 'total_tokens'], ['completedAt', 'completed_at'],
];

/** Parses a nullable JSON text column using a fallback JSON literal. */
export const parseJson = <T>(raw: unknown, fb: string): T =>
  JSON.parse((raw as string | null) ?? fb) as T;

/** Maps a SQLite `node_turn_events` row into a `PersistedTurnEvent`. */
export function mapEventRow(r: SqlRow): PersistedTurnEvent {
  return {
    id: String(r.id), turnId: String(r.turn_id), seq: Number(r.seq),
    eventType: r.event_type as TurnEventKind,
    ...(r.tool_name != null ? { toolName: String(r.tool_name) } : {}),
    payload: parseJson<Record<string, unknown>>(r.payload_json, '{}'), createdAt: String(r.created_at),
  };
}

/** Maps a SQLite `node_turns` row into a `PersistedNodeTurn`. */
export function mapTurnRow(r: SqlRow): PersistedNodeTurn {
  return {
    id: String(r.id), projectId: String(r.project_id),
    conversationNodeId: String(r.conversation_node_id), turnIndex: Number(r.turn_index),
    role: r.role as PersistedNodeTurn['role'], status: String(r.status),
    provider: String(r.provider), modelId: String(r.model_id), content: String(r.content),
    ...(r.reasoning_text != null ? { reasoningText: String(r.reasoning_text) } : {}),
    attachments: parseJson<TurnAttachmentMeta[]>(r.attachments_json, '[]'),
    skills: parseJson<string[]>(r.skills_json, '[]'), mcpTools: parseJson<string[]>(r.mcp_tools_json, '[]'),
    ...(r.checkpoint_id != null ? { checkpointId: String(r.checkpoint_id) } : {}),
    ...(Number(r.input_tokens ?? 0) > 0 ? { inputTokens: Number(r.input_tokens) } : {}),
    ...(Number(r.output_tokens ?? 0) > 0 ? { outputTokens: Number(r.output_tokens) } : {}),
    ...(Number(r.input_cost_usd ?? 0) > 0 ? { inputCostUsd: Number(r.input_cost_usd) } : {}),
    ...(Number(r.output_cost_usd ?? 0) > 0 ? { outputCostUsd: Number(r.output_cost_usd) } : {}),
    costUsd: Number(r.cost_usd), totalTokens: Number(r.total_tokens), createdAt: String(r.created_at),
    ...(r.completed_at != null ? { completedAt: String(r.completed_at) } : {}),
  };
}

/** Normalizes a `CreateTurnInput` with defaults into a persistable `PersistedNodeTurn`. */
export function buildTurnRecord(input: CreateTurnInput, turnIndex: number): PersistedNodeTurn {
  return {
    id: input.id ?? randomUUID(), projectId: input.projectId,
    conversationNodeId: input.conversationNodeId, turnIndex, role: input.role,
    status: input.status ?? 'RUNNING', provider: input.provider, modelId: input.modelId,
    content: input.content ?? '', attachments: input.attachments ?? [],
    skills: input.skills ?? [], mcpTools: input.mcpTools ?? [],
    costUsd: input.costUsd ?? 0, totalTokens: input.totalTokens ?? 0,
    createdAt: input.createdAt ?? new Date().toISOString(),
    ...(input.inputTokens !== undefined ? { inputTokens: input.inputTokens } : {}),
    ...(input.outputTokens !== undefined ? { outputTokens: input.outputTokens } : {}),
    ...(input.inputCostUsd !== undefined ? { inputCostUsd: input.inputCostUsd } : {}),
    ...(input.outputCostUsd !== undefined ? { outputCostUsd: input.outputCostUsd } : {}),
    ...(input.reasoningText !== undefined ? { reasoningText: input.reasoningText } : {}),
    ...(input.checkpointId !== undefined ? { checkpointId: input.checkpointId } : {}),
    ...(input.completedAt !== undefined ? { completedAt: input.completedAt } : {}),
  };
}

/** Serializes a `PersistedNodeTurn` into positional SQLite parameters for `INSERT_TURN_SQL`. */
export const turnParams = (t: PersistedNodeTurn): SqlVal[] => [
  t.id, t.projectId, t.conversationNodeId, t.turnIndex, t.role, t.status, t.provider,
  t.modelId, t.content, t.reasoningText ?? null, JSON.stringify(t.attachments ?? []),
  JSON.stringify(t.skills ?? []), JSON.stringify(t.mcpTools ?? []), t.checkpointId ?? null,
  t.inputTokens ?? 0, t.outputTokens ?? 0, t.inputCostUsd ?? 0, t.outputCostUsd ?? 0,
  t.costUsd ?? 0, t.totalTokens ?? 0, t.createdAt, t.completedAt ?? null,
];

/** Serializes a `PersistedTurnEvent` into positional SQLite parameters for `INSERT_EVENT_SQL`. */
export const eventParams = (e: PersistedTurnEvent, fallbackTurnId?: string): SqlVal[] => [
  e.id, e.turnId || fallbackTurnId || '', e.seq, e.eventType,
  e.toolName ?? null, JSON.stringify(e.payload ?? {}), e.createdAt,
];

/** Builds a parameterized `UPDATE node_turns` statement for non-undefined outcome patch fields. */
export function buildOutcomeUpdate(turnId: string, patch: UpdateTurnOutcomeInput): { sql: string; params: SqlVal[] } | null {
  const sets: string[] = [];
  const params: SqlVal[] = [];
  for (const [prop, col] of OUTCOME_COLUMNS) {
    const val = patch[prop];
    if (val !== undefined) { sets.push(`${col} = ?`); params.push(val); }
  }
  if (sets.length === 0) return null;
  params.push(turnId);
  return { sql: `UPDATE node_turns SET ${sets.join(', ')} WHERE id = ?`, params };
}

/** Hydrates turn rows with their grouped execution event rows. */
export function hydrateTurnsWithEvents(turnRows: SqlRow[], eventRows: SqlRow[]): PersistedNodeTurn[] {
  const byTurn = new Map<string, PersistedTurnEvent[]>();
  for (const row of eventRows) {
    const evt = mapEventRow(row);
    const list = byTurn.get(evt.turnId);
    if (list) list.push(evt); else byTurn.set(evt.turnId, [evt]);
  }
  return turnRows.map((row) => ({ ...mapTurnRow(row), events: byTurn.get(String(row.id)) ?? [] }));
}
