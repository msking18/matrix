/**
 * @fileoverview Read-only history recall tools (`search_chat_history`, `read_turn`)
 * allowing agents to retrieve exact earlier turns after cold-resume projection.
 */
import type { PersistedTurnView } from '../../../ipc/harness-contracts.ts';
import type { TurnStore } from '../turn-store.ts';

const MAX_READ_TURN_CHARS = 12_000;
const DEFAULT_SEARCH_LIMIT = 8;

function getSafeTranscript(turnStore?: TurnStore): PersistedTurnView[] {
  if (!turnStore) return [];
  try { return turnStore.getTranscript(); } catch { return []; }
}

function buildSnippet(text: string, query: string, maxChars = 240): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= maxChars) return flat;
  const idx = flat.toLowerCase().indexOf(query.toLowerCase());
  if (idx < 0) return `${flat.slice(0, maxChars - 1)}…`;
  const start = Math.max(0, idx - Math.floor(maxChars * 0.35));
  const end = Math.min(flat.length, start + maxChars);
  const pre = start > 0 ? '…' : '';
  const post = end < flat.length ? '…' : '';
  return `${pre}${flat.slice(start, end)}${post}`;
}

/** Searches the current chat's full persisted transcript for matching keywords. */
export function runSearchChatHistory(params: {
  turnStore?: TurnStore;
  query: string;
  limit?: number;
  role?: 'user' | 'assistant' | 'system';
}): string {
  const query = params.query.trim();
  if (!query) {
    return JSON.stringify({ ok: false, error: 'query is required for search_chat_history.' });
  }
  const transcript = getSafeTranscript(params.turnStore);
  if (transcript.length === 0) {
    return JSON.stringify({ ok: true, totalMatches: 0, results: [] });
  }
  const limit = Math.max(1, Math.min(25, Math.floor(params.limit ?? DEFAULT_SEARCH_LIMIT)));
  const qLower = query.toLowerCase();
  const terms = qLower.split(/\s+/).filter((t) => t.length >= 2);
  const scored: Array<{ turn: PersistedTurnView; score: number }> = [];

  for (const t of transcript) {
    if (params.role && t.role !== params.role) continue;
    const hay = `${t.content || ''}\n${t.reasoningText || ''}`.toLowerCase();
    let score = 0;
    if (hay.includes(qLower)) score += 10;
    for (const term of terms) if (hay.includes(term)) score += 1;
    if (score > 0) scored.push({ turn: t, score });
  }

  scored.sort((a, b) => b.score - a.score || b.turn.turnIndex - a.turn.turnIndex);
  const results = scored.slice(0, limit).map(({ turn, score }) => ({
    turnIndex: turn.turnIndex,
    turnId: turn.id,
    role: turn.role,
    modelId: turn.modelId,
    createdAt: turn.createdAt,
    score,
    contentLength: (turn.content || '').length,
    snippet: buildSnippet(turn.content || '', query),
  }));

  return JSON.stringify({ ok: true, query, totalMatches: scored.length, results });
}

/** Reads a single turn by `turnIndex` (or `turnId`) with `charOffset` pagination capped at 12,000 chars. */
export function runReadTurn(params: {
  turnStore?: TurnStore;
  turnIndex?: number;
  turnId?: string;
  charOffset?: number;
  maxChars?: number;
}): string {
  const transcript = getSafeTranscript(params.turnStore);
  let target: PersistedTurnView | undefined;
  if (typeof params.turnIndex === 'number' && Number.isFinite(params.turnIndex)) {
    target = transcript.find((t) => t.turnIndex === Math.floor(params.turnIndex!));
  } else if (params.turnId?.trim()) {
    target = transcript.find((t) => t.id === params.turnId!.trim());
  } else {
    return JSON.stringify({ ok: false, error: 'Provide turnIndex or turnId.' });
  }
  if (!target) {
    return JSON.stringify({ ok: false, error: 'Requested turn not found in current chat transcript.' });
  }

  const fullText = target.content || '';
  const totalChars = fullText.length;
  const offset = Math.max(0, Math.min(totalChars, Math.floor(params.charOffset ?? 0)));
  const pageSize = Math.max(256, Math.min(MAX_READ_TURN_CHARS, Math.floor(params.maxChars ?? MAX_READ_TURN_CHARS)));
  const slice = fullText.slice(offset, offset + pageSize);
  const nextOffset = offset + slice.length < totalChars ? offset + slice.length : null;

  return JSON.stringify({
    ok: true,
    turnIndex: target.turnIndex,
    turnId: target.id,
    role: target.role,
    provider: target.provider,
    modelId: target.modelId,
    createdAt: target.createdAt,
    charOffset: offset,
    totalChars,
    truncated: nextOffset !== null,
    nextOffset,
    content: slice,
  });
}
