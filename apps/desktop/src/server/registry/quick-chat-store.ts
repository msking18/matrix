/**
 * @fileoverview Global SQLite repository for workspace-independent quick chats,
 * rich turn transcripts, streaming event traces, and FinOps usage rollups (ADR D14).
 */
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ChatOrchestrationOverride, ProviderId, ThinkingLevel } from '../../../../../packages/shared-types/src/index.ts';
import type {
  QuickChatConversationView, PersistedTurnView, TurnStreamEvent, TurnStreamEventType,
} from '../../ipc/harness-contracts.ts';
import { initQuickChatSchema, mapConv, mapEvt, mapTurn, parseJson, type SqlRow, type SqlVal } from './quick-chat-store-sql.helper.ts';
import { QuickChatUsageLedger, type QuickChatUsageEntry, type QuickChatUsageRecord, type QuickChatUsageTotals } from './quick-chat-usage-ledger.ts';
import { QuickChatTasksStore } from './quick-chat-tasks-store.ts';
import { cleanupQuickChatTempDir, resolveQuickChatTempDir } from '../turns/guards/quick-chat-workspace.helper.ts';

/** Input payload for creating a global quick chat conversation. */
export interface CreateQuickChatInput { id?: string; title?: string; provider?: ProviderId; modelId?: string; apiKeyId?: string | null; thinkingLevel?: ThinkingLevel; orchestrateEnabled?: boolean; orchestrationOverride?: ChatOrchestrationOverride; }
/** Input payload for updating metadata on a quick chat conversation. */
export interface UpdateQuickChatInput { conversationId: string; title?: string; provider?: ProviderId; modelId?: string; apiKeyId?: string | null; thinkingLevel?: ThinkingLevel; orchestrateEnabled?: boolean; orchestrationOverride?: ChatOrchestrationOverride; }
/** Input payload for persisting a new quick chat conversation turn. */
export interface CreateQuickChatTurnInput {
  id?: string; conversationId: string; turnIndex?: number; role: 'user' | 'assistant' | 'system';
  status?: string; provider: ProviderId; modelId: string; content?: string; reasoningText?: string;
  attachments?: PersistedTurnView['attachments']; skills?: string[]; mcpTools?: string[];
  inputTokens?: number; outputTokens?: number; inputCostUsd?: number; outputCostUsd?: number;
  costUsd?: number; totalTokens?: number; createdAt?: string; completedAt?: string;
}
/** Partial outcome fields applied to an in-flight or completed quick chat turn. */
export interface UpdateQuickChatTurnInput {
  status?: string; provider?: ProviderId; modelId?: string; content?: string;
  reasoningText?: string | null; inputTokens?: number; outputTokens?: number;
  inputCostUsd?: number; outputCostUsd?: number; costUsd?: number; totalTokens?: number; completedAt?: string | null;
}
/** Input payload for appending a streaming execution event to a quick chat turn. */
export interface AppendQuickChatEventInput {
  id?: string; runId?: string; turnId: string; seq: number;
  eventType: TurnStreamEventType; toolName?: string; payload: Record<string, unknown>; createdAt?: string;
}

const OUTCOME_COLS: Array<[keyof UpdateQuickChatTurnInput, string]> = [
  ['status', 'status'], ['provider', 'provider'], ['modelId', 'model_id'], ['content', 'content'],
  ['reasoningText', 'reasoning_text'], ['inputTokens', 'input_tokens'], ['outputTokens', 'output_tokens'],
  ['inputCostUsd', 'input_cost_usd'], ['outputCostUsd', 'output_cost_usd'],
  ['costUsd', 'cost_usd'], ['totalTokens', 'total_tokens'], ['completedAt', 'completed_at'],
];

/** SQLite persistence store for global quick chats and their streaming transcripts. */
export class QuickChatStore {
  readonly #db: DatabaseSync;
  readonly #usage: QuickChatUsageLedger;
  readonly #tempRoot: string;
  readonly tasks: QuickChatTasksStore;

  constructor(db: DatabaseSync, tempRoot?: string) {
    this.#db = db;
    this.#tempRoot = tempRoot?.trim() || join(tmpdir(), 'matrix-temp', 'quick-chat');
    initQuickChatSchema(this.#db);
    this.#usage = new QuickChatUsageLedger(this.#db); this.tasks = new QuickChatTasksStore(this.#db);
  }

  /** Returns the Matrix-managed default temp folder path for `conversationId`. */
  getDefaultTempDir(conversationId: string): string { return resolveQuickChatTempDir(this.#tempRoot, conversationId); }
  private attachTempDir(c: QuickChatConversationView): QuickChatConversationView { return { ...c, defaultTempDir: this.getDefaultTempDir(c.id) }; }

  /** Lists active and archived quick chat conversations ordered by most recently updated. */
  list(includeArchived = true): { active: QuickChatConversationView[]; archived: QuickChatConversationView[] } {
    const rows = (this.#db.prepare('SELECT * FROM quick_chat_conversations ORDER BY updated_at DESC, created_at DESC, id DESC').all() as SqlRow[]).map((r) => this.attachTempDir(mapConv(r)));
    return { active: rows.filter((c) => c.archivedAt === null), archived: includeArchived ? rows.filter((c) => c.archivedAt !== null) : [] };
  }
  /** Fetches a single quick chat conversation by ID, or `null` if missing. */
  get(id: string): QuickChatConversationView | null {
    const row = this.#db.prepare('SELECT * FROM quick_chat_conversations WHERE id = ?').get(id) as SqlRow | undefined;
    return row ? this.attachTempDir(mapConv(row)) : null;
  }
  /** Creates a new global quick chat conversation record. */
  create(input: CreateQuickChatInput = {}): QuickChatConversationView {
    const now = new Date().toISOString(), id = input.id?.trim() || `qc-${randomUUID()}`, title = input.title?.trim() || 'Untitled Quick Chat', provider: ProviderId = input.provider ?? 'gemini', modelId = input.modelId?.trim() || 'gemini-2.5-pro', activeApiKeyId = input.apiKeyId?.trim() || null, thinkingLevel = input.thinkingLevel ?? 'auto', orchestrateEnabled = input.orchestrateEnabled ? 1 : 0, orchJson = input.orchestrationOverride ? JSON.stringify(input.orchestrationOverride) : null;
    this.#db.prepare('INSERT INTO quick_chat_conversations (id, title, provider, model_id, active_api_key_id, thinking_level, orchestrate_enabled, orchestration_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(id, title, provider, modelId, activeApiKeyId, thinkingLevel, orchestrateEnabled, orchJson, now, now);
    return this.requireConversation(id);
  }
  /** Updates title, provider, or model metadata on an existing quick chat conversation. */
  update(input: UpdateQuickChatInput): QuickChatConversationView {
    this.requireConversation(input.conversationId);
    const sets: string[] = ['updated_at = ?'], params: SqlVal[] = [new Date().toISOString()];
    if (input.title?.trim()) { sets.push('title = ?'); params.push(input.title.trim()); }
    if (input.provider) { sets.push('provider = ?'); params.push(input.provider); }
    if (input.modelId?.trim()) { sets.push('model_id = ?'); params.push(input.modelId.trim()); }
    if (input.apiKeyId !== undefined) { sets.push('active_api_key_id = ?'); params.push(input.apiKeyId?.trim() || null); }
    if (input.thinkingLevel) { sets.push('thinking_level = ?'); params.push(input.thinkingLevel); }
    if (input.orchestrateEnabled !== undefined) { sets.push('orchestrate_enabled = ?'); params.push(input.orchestrateEnabled ? 1 : 0); }
    if (input.orchestrationOverride !== undefined) { sets.push('orchestration_json = ?'); params.push(input.orchestrationOverride ? JSON.stringify(input.orchestrationOverride) : null); }
    params.push(input.conversationId);
    this.#db.prepare(`UPDATE quick_chat_conversations SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    return this.requireConversation(input.conversationId);
  }
  /** Archives or restores a quick chat conversation. */
  setArchived(conversationId: string, archived: boolean): { conversationId: string; archivedAt: string | null } {
    this.requireConversation(conversationId);
    const now = new Date().toISOString(), archivedAt = archived ? now : null;
    this.#db.prepare('UPDATE quick_chat_conversations SET archived_at = ?, updated_at = ? WHERE id = ?').run(archivedAt, now, conversationId);
    return { conversationId, archivedAt };
  }
  /** Persists approved working folder and/or session-allowed capabilities for a quick chat. */
  setWorkspacePolicy(conversationId: string, patch: { workingDir?: string | null; addCapability?: string }): QuickChatConversationView {
    const cur = this.requireConversation(conversationId);
    const sets: string[] = ['updated_at = ?'], params: SqlVal[] = [new Date().toISOString()];
    if (patch.workingDir !== undefined) { sets.push('working_dir = ?'); params.push(patch.workingDir); }
    if (patch.addCapability) {
      const next = Array.from(new Set([...(cur.approvedCapabilities ?? []), patch.addCapability]));
      sets.push('approved_caps_json = ?'); params.push(JSON.stringify(next));
    }
    params.push(conversationId);
    this.#db.prepare(`UPDATE quick_chat_conversations SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    return this.requireConversation(conversationId);
  }
  /** Permanently deletes a quick chat conversation, its cascaded turns/events, and its Matrix temp folder. */
  delete(conversationId: string): { conversationId: string; deleted: boolean } {
    const res = this.#db.prepare('DELETE FROM quick_chat_conversations WHERE id = ?').run(conversationId);
    const deleted = Number(res.changes ?? 0) > 0;
    if (deleted) cleanupQuickChatTempDir(this.#tempRoot, conversationId);
    return { conversationId, deleted };
  }
  /** Records target workspace promotion coordinates and archives the quick chat conversation. */
  markPromoted(conversationId: string, workspaceDir: string, nodeId: string): QuickChatConversationView {
    this.requireConversation(conversationId);
    const now = new Date().toISOString();
    this.#db.prepare('UPDATE quick_chat_conversations SET promoted_workspace_dir = ?, promoted_node_id = ?, archived_at = COALESCE(archived_at, ?), updated_at = ? WHERE id = ?').run(workspaceDir, nodeId, now, now, conversationId);
    return this.requireConversation(conversationId);
  }
  /** Returns the next sequential 0-based turn index for a quick chat conversation. */
  nextTurnIndex(conversationId: string): number {
    const row = this.#db.prepare('SELECT COALESCE(MAX(turn_index), -1) AS max_idx FROM quick_chat_turns WHERE conversation_id = ?').get(conversationId) as { max_idx: number };
    return Number(row.max_idx) + 1;
  }
  /** Persists a new user, assistant, or system turn in a quick chat conversation. */
  createTurn(input: CreateQuickChatTurnInput): PersistedTurnView {
    this.requireConversation(input.conversationId);
    const id = input.id ?? randomUUID(), turnIndex = input.turnIndex ?? this.nextTurnIndex(input.conversationId), status = input.status ?? 'RUNNING';
    const content = input.content ?? '', createdAt = input.createdAt ?? new Date().toISOString();
    const inputTokens = input.inputTokens ?? 0, outputTokens = input.outputTokens ?? 0, inputCostUsd = input.inputCostUsd ?? 0, outputCostUsd = input.outputCostUsd ?? 0, costUsd = input.costUsd ?? 0, totalTokens = input.totalTokens ?? 0;
    this.#db.prepare('INSERT INTO quick_chat_turns (id, conversation_id, turn_index, role, status, provider, model_id, content, reasoning_text, attachments_json, skills_json, mcp_tools_json, input_tokens, output_tokens, input_cost_usd, output_cost_usd, cost_usd, total_tokens, created_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      id, input.conversationId, turnIndex, input.role, status, input.provider, input.modelId, content, input.reasoningText ?? null,
      JSON.stringify(input.attachments ?? []), JSON.stringify(input.skills ?? []), JSON.stringify(input.mcpTools ?? []),
      inputTokens, outputTokens, inputCostUsd, outputCostUsd, costUsd, totalTokens, createdAt, input.completedAt ?? null,
    );
    this.syncTotals(input.conversationId);
    return {
      id, turnIndex, role: input.role, status, provider: input.provider, modelId: input.modelId, content, ...(input.reasoningText !== undefined ? { reasoningText: input.reasoningText } : {}),
      attachments: input.attachments ?? [], skills: input.skills ?? [], mcpTools: input.mcpTools ?? [], inputTokens, outputTokens, inputCostUsd, outputCostUsd, costUsd, totalTokens, createdAt, ...(input.completedAt !== undefined ? { completedAt: input.completedAt } : {}), events: [],
    };
  }
  /** Fetches minimal turn metadata for revert/edit hydration, or `null` if missing. */
  getTurnById(conversationId: string, turnId: string): { id: string; turnIndex: number; role: string; content: string; attachments: PersistedTurnView['attachments']; skills: string[]; mcpTools: string[] } | null {
    const r = this.#db.prepare('SELECT id, turn_index, role, content, attachments_json, skills_json, mcp_tools_json FROM quick_chat_turns WHERE conversation_id = ? AND id = ?').get(conversationId, turnId) as SqlRow | undefined;
    return r ? { id: String(r.id), turnIndex: Number(r.turn_index), role: String(r.role), content: String(r.content), attachments: parseJson(r.attachments_json, '[]'), skills: parseJson(r.skills_json, '[]'), mcpTools: parseJson(r.mcp_tools_json, '[]') } : null;
  }
  /** Deletes turns at or after `fromTurnIndex`, refreshes rollup totals, and returns deleted count. */
  deleteTurnsFromIndex(conversationId: string, fromTurnIndex: number): number {
    const res = this.#db.prepare('DELETE FROM quick_chat_turns WHERE conversation_id = ? AND turn_index >= ?').run(conversationId, fromTurnIndex);
    this.syncTotals(conversationId);
    return Number(res.changes ?? 0);
  }
  /** Patches turn status/content/cost outcome fields and refreshes conversation rollup totals. */
  updateTurnOutcome(turnId: string, patch: UpdateQuickChatTurnInput): void {
    const turn = this.#db.prepare('SELECT conversation_id FROM quick_chat_turns WHERE id = ?').get(turnId) as { conversation_id: string } | undefined;
    if (!turn) throw new Error(`Unknown quick chat turn "${turnId}"`);
    const sets: string[] = [], params: SqlVal[] = [];
    for (const [prop, col] of OUTCOME_COLS) if (patch[prop] !== undefined) { sets.push(`${col} = ?`); params.push(patch[prop]!); }
    if (sets.length === 0) return;
    params.push(turnId);
    this.#db.prepare(`UPDATE quick_chat_turns SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    this.syncTotals(turn.conversation_id);
  }
  /** Appends a streaming execution event to a quick chat turn. */
  appendEvent(input: AppendQuickChatEventInput): TurnStreamEvent {
    const id = input.id ?? randomUUID(), createdAt = input.createdAt ?? new Date().toISOString();
    this.#db.prepare('INSERT INTO quick_chat_events (id, turn_id, seq, event_type, tool_name, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, input.turnId, input.seq, input.eventType, input.toolName ?? null, JSON.stringify(input.payload ?? {}), createdAt);
    return { runId: input.runId ?? input.turnId, turnId: input.turnId, seq: input.seq, eventType: input.eventType, ...(input.toolName !== undefined ? { toolName: input.toolName } : {}), payload: input.payload, createdAt };
  }
  /** Loads the conversation record and chronologically ordered transcript with hydrated events. */
  getTranscript(conversationId: string): { conversation: QuickChatConversationView; transcript: PersistedTurnView[] } {
    const conversation = this.requireConversation(conversationId);
    const turnRows = this.#db.prepare('SELECT * FROM quick_chat_turns WHERE conversation_id = ? ORDER BY turn_index ASC, created_at ASC, id ASC').all(conversationId) as SqlRow[];
    if (turnRows.length === 0) return { conversation, transcript: [] };
    const eventRows = this.#db.prepare(
      `SELECT e.* FROM quick_chat_events e INNER JOIN quick_chat_turns t ON t.id = e.turn_id
       WHERE t.conversation_id = ?
         AND NOT (t.status != 'STREAMING' AND (
           (e.event_type = 'thought_delta' AND length(COALESCE(t.reasoning_text, '')) > 0) OR
           (e.event_type = 'assistant_delta' AND length(COALESCE(t.content, '')) > 0)
         ))
       ORDER BY e.turn_id ASC, e.seq ASC, e.created_at ASC, e.id ASC`,
    ).all(conversationId) as SqlRow[];
    const byTurn = new Map<string, TurnStreamEvent[]>();
    for (const row of eventRows) { const evt = mapEvt(row), list = byTurn.get(evt.turnId); if (list) list.push(evt); else byTurn.set(evt.turnId, [evt]); }
    return { conversation, transcript: turnRows.map((row) => ({ ...mapTurn(row), events: byTurn.get(String(row.id)) ?? [] })) };
  }
  /** Records or updates an atomic quick chat usage ledger entry. */
  recordUsage(entry: QuickChatUsageEntry): void { this.#usage.recordUsage(entry); }
  listUsage(sinceIso?: string): QuickChatUsageRecord[] { return this.#usage.listUsage(sinceIso); }
  getUsageTotals(sinceIso?: string): QuickChatUsageTotals { return this.#usage.getUsageTotals(sinceIso); }
  private requireConversation(id: string): QuickChatConversationView { const c = this.get(id); if (!c) throw new Error(`Unknown quick chat conversation "${id}"`); return c; }
  private syncTotals(conversationId: string): void {
    this.#db.prepare(`UPDATE quick_chat_conversations SET total_cost_usd = (SELECT COALESCE(SUM(cost_usd), 0) FROM quick_chat_turns WHERE conversation_id = ?), total_tokens = (SELECT COALESCE(SUM(total_tokens), 0) FROM quick_chat_turns WHERE conversation_id = ?), total_input_tokens = (SELECT COALESCE(SUM(input_tokens), 0) FROM quick_chat_turns WHERE conversation_id = ?), total_output_tokens = (SELECT COALESCE(SUM(output_tokens), 0) FROM quick_chat_turns WHERE conversation_id = ?), total_input_cost_usd = (SELECT COALESCE(SUM(input_cost_usd), 0) FROM quick_chat_turns WHERE conversation_id = ?), total_output_cost_usd = (SELECT COALESCE(SUM(output_cost_usd), 0) FROM quick_chat_turns WHERE conversation_id = ?), updated_at = ? WHERE id = ?`)
      .run(conversationId, conversationId, conversationId, conversationId, conversationId, conversationId, new Date().toISOString(), conversationId);
  }
}

// DEV_COMPAT(MX-141): remove ImpromptuStore alias before v1.0.0 release
export { QuickChatStore as ImpromptuStore };
