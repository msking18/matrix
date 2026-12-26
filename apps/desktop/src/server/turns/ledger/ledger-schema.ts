/**
 * @fileoverview Structured Context Ledger schema, factory, and append-only merge helpers
 * for lossless cold-resume and mid-chat model/role handoffs.
 */
import type { ProviderId } from '../../../../../../packages/shared-types/src/index.ts';

export interface LedgerPinnedItem {
  id: string;
  text: string;
  sourceTurnIndex: number;
  createdAt: string;
}

export interface LedgerSegment {
  id: string;
  turnStart: number;
  turnEnd: number;
  topic: string;
  summary: string;
  decisions: string[];
  artifacts: string[];
  sealedAt: string;
}

export interface LedgerTodoItem {
  id: string;
  text: string;
  status: 'open' | 'in_progress' | 'done' | 'blocked';
  updatedAt: string;
}

export interface LedgerFailedApproach {
  id: string;
  fingerprint: string;
  toolName: string;
  errorCode: string;
  summary: string;
  turnIndex: number;
  recordedAt: string;
}

export interface LastExecutedModel {
  provider: ProviderId;
  modelId: string;
  apiKeyId?: string | null;
  stickyUpstreamProvider?: string;
  isStrictCoordinator: boolean;
  completedAt: string;
}

export interface FrozenCompactionEpoch {
  compactedUpToTurnIndex: number;
  blockContent: string;
  compactedTurnCount: number;
  budgetTriggerTokens: number;
}

export interface ChatContextLedger {
  version: 1;
  scopeKey: string;
  updatedAt: string;
  lastTurnIndex: number;
  lastExecutedModel?: LastExecutedModel;
  frozenEpoch?: FrozenCompactionEpoch;
  currentTask: string;
  pinned: LedgerPinnedItem[];
  inherited: string[];
  openTodos: LedgerTodoItem[];
  failedApproaches: LedgerFailedApproach[];
  segments: LedgerSegment[];
}

export interface LedgerUpdatePatch {
  lastTurnIndex?: number;
  lastExecutedModel?: LastExecutedModel;
  frozenEpoch?: FrozenCompactionEpoch | null;
  currentTask?: string;
  pinnedAdd?: LedgerPinnedItem[];
  inherited?: string[];
  openTodos?: LedgerTodoItem[];
  failedApproachesAdd?: LedgerFailedApproach[];
  segmentsAdd?: LedgerSegment[];
}

export function createEmptyLedger(scopeKey: string): ChatContextLedger {
  return {
    version: 1,
    scopeKey,
    updatedAt: new Date().toISOString(),
    lastTurnIndex: -1,
    currentTask: '',
    pinned: [],
    inherited: [],
    openTodos: [],
    failedApproaches: [],
    segments: [],
  };
}

/**
 * Merges a patch into an existing ledger with strict invariants:
 * - Sealed `segments` are immutable (existing IDs and turn ranges are never overwritten).
 * - `failedApproaches` are append-only and deduplicated by `fingerprint`.
 * - `pinned` items are deduplicated by normalized text.
 * - `openTodos` are upserted by `id`.
 */
export function mergeLedgerUpdate(
  base: ChatContextLedger,
  patch: LedgerUpdatePatch,
  nowIso = new Date().toISOString(),
): ChatContextLedger {
  const pinnedMap = new Map<string, LedgerPinnedItem>();
  for (const p of base.pinned) pinnedMap.set(p.text.trim().toLowerCase(), p);
  for (const p of patch.pinnedAdd ?? []) {
    const k = p.text.trim().toLowerCase();
    if (k && !pinnedMap.has(k)) pinnedMap.set(k, p);
  }

  const todoMap = new Map<string, LedgerTodoItem>();
  for (const t of base.openTodos) todoMap.set(t.id, t);
  for (const t of patch.openTodos ?? []) todoMap.set(t.id, t);

  const failSet = new Set<string>(base.failedApproaches.map((f) => f.fingerprint));
  const failedApproaches = [...base.failedApproaches];
  for (const f of patch.failedApproachesAdd ?? []) {
    if (!f.fingerprint || failSet.has(f.fingerprint)) continue;
    failSet.add(f.fingerprint);
    failedApproaches.push(f);
  }

  const segIds = new Set<string>(base.segments.map((s) => s.id));
  const segments = [...base.segments];
  for (const s of patch.segmentsAdd ?? []) {
    if (segIds.has(s.id)) continue;
    segIds.add(s.id);
    segments.push(s);
  }
  segments.sort((a, b) => a.turnStart - b.turnStart);

  const inherited = patch.inherited !== undefined
    ? [...new Set(patch.inherited.map((x) => x.trim()).filter(Boolean))]
    : [...base.inherited];

  const frozenEpoch = patch.frozenEpoch === null ? undefined : (patch.frozenEpoch ?? base.frozenEpoch);

  return {
    version: 1,
    scopeKey: base.scopeKey,
    updatedAt: nowIso,
    lastTurnIndex: patch.lastTurnIndex !== undefined ? Math.max(base.lastTurnIndex, patch.lastTurnIndex) : base.lastTurnIndex,
    lastExecutedModel: patch.lastExecutedModel ?? base.lastExecutedModel,
    ...(frozenEpoch ? { frozenEpoch } : {}),
    currentTask: patch.currentTask !== undefined ? patch.currentTask : base.currentTask,
    pinned: [...pinnedMap.values()],
    inherited,
    openTodos: [...todoMap.values()],
    failedApproaches,
    segments,
  };
}
