/**
 * @fileoverview Deterministic, zero-cost shadow Context Ledger updater executed after turns.
 * Seals immutable topic segments from raw persisted turns, deduplicates failed approaches,
 * and never promotes untrusted tool-output text into `pinned`.
 */
import type { PersistedTurnView } from '../../../ipc/harness-contracts.ts';
import type { FailedApproachRecord } from '../guidance/loop-detector.ts';
import { stripPhaseMarkers } from '../context/phase-marker-parser.helper.ts';
import {
  mergeLedgerUpdate,
  type ChatContextLedger,
  type FrozenCompactionEpoch,
  type LastExecutedModel,
  type LedgerFailedApproach,
  type LedgerPinnedItem,
  type LedgerSegment,
  type LedgerTodoItem,
} from './ledger-schema.ts';

const SEGMENT_SPAN_TURNS = 6;
const CONSTRAINT_RE = /\b(always|never|must|must not|do not|don't|required|strictly|keep|preserve|only use|avoid)\b/i;
const DECISION_RE = /\b(decided|switched to|using|replaced|renamed|default(?:s|ed)? to|enabled|disabled|removed|added|created|updated|fixed)\b/i;
const FILE_PATH_RE = /\b(?:[\w.-]+[\\/])+[\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|py|rs|go|css|html|sql|ya?ml)\b/g;

function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, Math.max(0, max - 1))}…`;
}

function extractPinnedFromUserText(text: string, turnIndex: number, nowIso: string): LedgerPinnedItem[] {
  const out: LedgerPinnedItem[] = [];
  const sentences = text.split(/[\n.!?]+/).map((s) => s.trim()).filter((s) => s.length >= 16 && s.length <= 240);
  for (const s of sentences) {
    if (!CONSTRAINT_RE.test(s)) continue;
    // Skip quoted blocks / fenced code pasted from external outputs.
    if (s.startsWith('>') || s.startsWith('```') || s.includes('<tool_output')) continue;
    out.push({
      id: `pin-${turnIndex}-${out.length}`,
      text: truncate(s, 220),
      sourceTurnIndex: turnIndex,
      createdAt: nowIso,
    });
    if (out.length >= 3) break;
  }
  return out;
}

function sealSegment(turns: readonly PersistedTurnView[], nowIso: string): LedgerSegment | null {
  if (turns.length === 0) return null;
  const turnStart = turns[0]!.turnIndex;
  const turnEnd = turns[turns.length - 1]!.turnIndex;
  const firstUser = turns.find((t) => t.role === 'user')?.content ?? turns[0]!.content ?? '';
  const topic = truncate(firstUser.split('\n')[0] || `Turns ${turnStart}-${turnEnd}`, 80);

  const decisions: string[] = [];
  const artifacts = new Set<string>();
  const summaryParts: string[] = [];

  for (const t of turns) {
    const body = stripPhaseMarkers(t.content || '').trim();
    if (body) {
      if (t.role === 'user') summaryParts.push(`U: ${truncate(body, 110)}`);
      else if (t.role === 'assistant') {
        summaryParts.push(`A: ${truncate(body, 140)}`);
        for (const s of body.split(/[\n.!?]+/).map((x) => x.trim())) {
          if (s.length >= 18 && s.length <= 160 && DECISION_RE.test(s) && decisions.length < 4) {
            decisions.push(truncate(s, 120));
          }
        }
      }
      const matches = body.match(FILE_PATH_RE);
      if (matches) for (const m of matches.slice(0, 6)) artifacts.add(m.replace(/\\/g, '/'));
    }
    for (const ev of t.events ?? []) {
      const p = ev.payload as Record<string, unknown> | undefined;
      if (!p) continue;
      if (ev.eventType === 'tool_diff' && typeof p.filePath === 'string' && p.filePath.trim()) {
        artifacts.add(p.filePath.replace(/\\/g, '/'));
      } else if (ev.eventType === 'tool_result' && typeof p.editedFile === 'string' && p.editedFile.trim()) {
        artifacts.add(p.editedFile.replace(/\\/g, '/'));
      }
    }
  }

  return {
    id: `seg-${turnStart}-${turnEnd}`,
    turnStart,
    turnEnd,
    topic,
    summary: truncate(summaryParts.join(' | '), 480),
    decisions,
    artifacts: [...artifacts].slice(0, 8),
    sealedAt: nowIso,
  };
}

/**
 * Updates the shadow Context Ledger deterministically after a turn completes.
 * - Never promotes tool-output text into `pinned` (only raw `role === 'user'` text is scanned).
 * - Seals immutable `LedgerSegment`s for completed turn ranges older than the live tail.
 */
export function updateShadowLedgerAfterTurn(params: {
  ledger: ChatContextLedger;
  transcript: readonly PersistedTurnView[];
  lastExecutedModel?: LastExecutedModel;
  frozenEpoch?: FrozenCompactionEpoch | null;
  failedApproaches?: readonly FailedApproachRecord[];
  activeTasks?: ReadonlyArray<{ id: string; title: string; status?: string }>;
  keepLiveTailTurns?: number;
  nowIso?: string;
}): ChatContextLedger {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const sorted = [...params.transcript].sort((a, b) => a.turnIndex - b.turnIndex);
  const keepTail = params.keepLiveTailTurns ?? 4;
  const maxTurnIndex = sorted.length > 0 ? sorted[sorted.length - 1]!.turnIndex : params.ledger.lastTurnIndex;

  const pinnedAdd: LedgerPinnedItem[] = [];
  for (const t of sorted) {
    if (t.role !== 'user' || t.turnIndex <= params.ledger.lastTurnIndex) continue;
    pinnedAdd.push(...extractPinnedFromUserText(t.content || '', t.turnIndex, nowIso));
  }

  const lastUserTurn = [...sorted].reverse().find((t) => t.role === 'user');
  const currentTask = lastUserTurn ? truncate(lastUserTurn.content || '', 320) : params.ledger.currentTask;

  const sealedEnd = params.ledger.segments.reduce((m, s) => Math.max(m, s.turnEnd), -1);
  const substantiveSorted = sorted.filter((t) => Boolean(t.content?.trim()));
  const sealable = substantiveSorted.slice(0, Math.max(0, substantiveSorted.length - keepTail)).filter((t) => t.turnIndex > sealedEnd);
  const segmentsAdd: LedgerSegment[] = [];
  for (let i = 0; i + SEGMENT_SPAN_TURNS <= sealable.length; i += SEGMENT_SPAN_TURNS) {
    const seg = sealSegment(sealable.slice(i, i + SEGMENT_SPAN_TURNS), nowIso);
    if (seg) segmentsAdd.push(seg);
  }

  const failedApproachesAdd: LedgerFailedApproach[] = (params.failedApproaches ?? []).map((f) => ({
    id: `fail-${maxTurnIndex}-${f.fingerprint.slice(0, 12)}`,
    fingerprint: f.fingerprint,
    toolName: f.toolName,
    errorCode: f.errorCode,
    summary: truncate(f.message, 220),
    turnIndex: maxTurnIndex,
    recordedAt: f.timestamp || nowIso,
  }));

  const openTodos: LedgerTodoItem[] | undefined = params.activeTasks
    ? params.activeTasks.map((t) => ({
        id: t.id,
        text: truncate(t.title, 200),
        status: t.status === 'done' || t.status === 'completed'
          ? 'done'
          : t.status === 'in_progress'
            ? 'in_progress'
            : t.status === 'blocked'
              ? 'blocked'
              : 'open',
        updatedAt: nowIso,
      }))
    : undefined;

  return mergeLedgerUpdate(params.ledger, {
    lastTurnIndex: maxTurnIndex,
    lastExecutedModel: params.lastExecutedModel,
    ...(params.frozenEpoch !== undefined ? { frozenEpoch: params.frozenEpoch } : {}),
    currentTask,
    pinnedAdd,
    ...(openTodos !== undefined ? { openTodos } : {}),
    failedApproachesAdd,
    segmentsAdd,
  }, nowIso);
}
