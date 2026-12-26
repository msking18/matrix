/**
 * @fileoverview Model-aware effective context window calculator, cache-safe Epoch Compaction,
 * and non-destructive model-switch re-fitting for Matrix agent turns (MX-115).
 */
import type { ChatMessage, ProviderId, ThinkingLevel } from '../../../../../../packages/shared-types/src/index.ts';
import { getModelPricing, type ModelPricing } from '../../../../../../packages/metering/src/index.ts';
import type { PersistedTurnView } from '../../../ipc/harness-contracts.ts';
import { selectEligibleHistory } from './prompt-budget.ts';
import type { FrozenCompactionEpoch } from '../ledger/ledger-schema.ts';

/** Rough chars-per-token ratio calibrated for mixed code + English prompts. */
export const CHARS_PER_TOKEN = 3.6;

/** Default auto-compaction trigger ratio (78% of effective input budget). */
export const EPOCH_COMPACT_TRIGGER_RATIO = 0.78;

/** Reserved tokens per thinking level when estimating usable input budget. */
const THINKING_RESERVE_TOKENS: Record<ThinkingLevel, number> = {
  off: 0,
  auto: 4_096,
  low: 2_048,
  medium: 8_192,
  high: 24_576,
  max: 32_768,
};

/** Computed per-model effective context budget and compaction thresholds. */
export interface EffectiveContextBudget {
  rawContextWindow: number;
  effectiveInputTokens: number;
  compactTriggerTokens: number;
  outputReserveTokens: number;
  thinkingReserveTokens: number;
  pricingCliffTokens: number | null;
  sweetSpotCapTokens: number | null;
  tpmCapTokens: number | null;
  historyCharBudget: number;
}

/** Fast, deterministic token estimator for prose + code. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/**
 * Computes the dynamic effective input budget for a model, accounting for:
 * - advertised `contextWindow` (fallback 128k)
 * - output & thinking token reserves
 * - free-tier TPM caps (Groq / Cerebras)
 * - `>200k` / `>100k` pricing-cliff awareness & configurable sweet-spot cap
 */
export function computeEffectiveContextBudget(params: {
  provider: ProviderId;
  modelId: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  thinkingLevel?: ThinkingLevel;
  isFreeTier?: boolean;
  sweetSpotCapTokens?: number | null;
  compactTriggerPct?: number;
  customPricingCatalog?: Record<string, ModelPricing>;
}): EffectiveContextBudget {
  const rawContextWindow = params.contextWindow && params.contextWindow > 0 ? params.contextWindow : 128_000;
  const outputReserveTokens = Math.min(
    Math.floor(rawContextWindow * 0.25),
    Math.max(1_024, (params.maxOutputTokens && params.maxOutputTokens > 0) ? params.maxOutputTokens : 16_384),
  );
  const thinkingReserveTokens = Math.min(
    Math.floor(rawContextWindow * 0.25),
    THINKING_RESERVE_TOKENS[params.thinkingLevel ?? 'auto'] ?? 4_096,
  );
  const pricing = getModelPricing(params.provider, params.modelId, params.customPricingCatalog);
  const pricingCliffTokens = pricing.contextThresholdTokens ?? null;

  // Respect pricing cliff (stay ~10% below e.g. 200k cliff by default) or configurable sweet-spot cap.
  const defaultSweetSpot = pricingCliffTokens
    ? Math.floor(pricingCliffTokens * 0.9)
    : rawContextWindow > 256_000
      ? 200_000
      : null;
  const sweetSpotCapTokens = params.sweetSpotCapTokens === null
    ? null
    : (params.sweetSpotCapTokens ?? defaultSweetSpot);

  const tpmCapTokens = params.isFreeTier && (params.provider === 'groq' || params.provider === 'cerebras')
    ? 6_000
    : null;

  let usable = Math.max(4_096, rawContextWindow - outputReserveTokens - thinkingReserveTokens);
  if (sweetSpotCapTokens && sweetSpotCapTokens > 0) usable = Math.min(usable, sweetSpotCapTokens);
  if (tpmCapTokens && tpmCapTokens > 0) usable = Math.min(usable, tpmCapTokens);

  const effectiveInputTokens = Math.max(2_048, usable);
  const triggerRatio = typeof params.compactTriggerPct === 'number' && Number.isFinite(params.compactTriggerPct)
    ? Math.max(50, Math.min(95, params.compactTriggerPct)) / 100
    : EPOCH_COMPACT_TRIGGER_RATIO;
  const compactTriggerTokens = Math.floor(effectiveInputTokens * triggerRatio);
  const historyCharBudget = Math.max(8_000, Math.floor(effectiveInputTokens * CHARS_PER_TOKEN));

  return {
    rawContextWindow,
    effectiveInputTokens,
    compactTriggerTokens,
    outputReserveTokens,
    thinkingReserveTokens,
    pricingCliffTokens,
    sweetSpotCapTokens,
    tpmCapTokens,
    historyCharBudget,
  };
}

/** Builds a structured, cache-stable `<compacted_history>` epoch checkpoint from older turns. */
export function buildCompactedHistoryBlock(params: {
  turns: Array<{ role: 'user' | 'assistant'; content: string }>;
  focus?: string;
  maxChars?: number;
}): string {
  const maxChars = Math.max(1_200, params.maxChars ?? 6_000);
  const focus = params.focus?.trim() || '';
  const focusTerms = focus
    ? focus.toLowerCase().split(/\s+/).filter((w) => w.length >= 3)
    : [];
  const firstUser = params.turns.find((t) => t.role === 'user')?.content?.replace(/\s+/g, ' ').trim().slice(0, 280);
  const header = [
    '<compacted_history>',
    `compacted_turns: ${params.turns.length}`,
    ...(focus ? [`focus: ${focus}`] : []),
    ...(firstUser ? [`origin_goal: ${firstUser}`] : []),
    'summary:',
  ];

  const lines: string[] = [];
  let used = header.join('\n').length + 32;
  for (let i = 0; i < params.turns.length; i += 1) {
    const t = params.turns[i]!;
    const clean = t.content.replace(/```[\s\S]*?```/g, '[code]').replace(/\s+/g, ' ').trim();
    const isFocused = focusTerms.length > 0 && focusTerms.some((term) => clean.toLowerCase().includes(term));
    const sliceLen = isFocused ? 360 : 180;
    const line = `- [${t.role}${isFocused ? ' *focus*' : ''}] ${clean.slice(0, sliceLen)}${clean.length > sliceLen ? '…' : ''}`;
    if (used + line.length + 1 > maxChars && lines.length > 0) {
      lines.push(`- … (${params.turns.length - i} additional turn(s) omitted)`);
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }

  return [...header, ...lines, '</compacted_history>'].join('\n');
}

/**
 * Cache-safe Epoch Compaction + Non-Destructive Model-Switch Re-fitting:
 * - Preserves full verbatim history from SQLite whenever total tokens fit under `compactTriggerTokens`
 *   (so switching UP to a larger model automatically re-hydrates verbatim turns, and prefix caches stay warm).
 * - When history exceeds `compactTriggerTokens` (or when switching DOWN to a smaller model),
 *   folds older turns into a single `<compacted_history>` epoch message with `cacheBreakpoint: true`
 *   and keeps the most recent turns verbatim.
 */
export function buildEpochManagedHistory(params: {
  history: PersistedTurnView[];
  budget: EffectiveContextBudget;
  systemTokens?: number;
  keepRecentTurns?: number;
  focus?: string;
  frozenEpoch?: FrozenCompactionEpoch;
}): {
  messages: ChatMessage[];
  compacted: boolean;
  compactedTurnCount: number;
  estimatedHistoryTokens: number;
  nextFrozenEpoch?: FrozenCompactionEpoch | null;
} {
  const allEligible = selectEligibleHistory(params.history);
  if (allEligible.length === 0) {
    return { messages: [], compacted: false, compactedTurnCount: 0, estimatedHistoryTokens: 0 };
  }

  // Respect explicit manual `/compact` checkpoint if present in raw history.
  let lastManualCompactIdx = -1;
  let manualCompactContent = '';
  for (let i = params.history.length - 1; i >= 0; i -= 1) {
    const h = params.history[i]!;
    if (h.role === 'system' && (h.content.includes('<compacted_history>') || h.content.includes('<MATRIX_COGNITIVE_HANDOFF>'))) {
      lastManualCompactIdx = i;
      manualCompactContent = h.content;
      break;
    }
  }

  const sysOverhead = params.systemTokens ?? 1_500;
  const availableForHistory = Math.max(1_000, params.budget.compactTriggerTokens - sysOverhead);
  const fullTokens = allEligible.reduce((sum, t) => sum + estimateTokens(t.content) + 8, 0);

  // If a manual /compact exists, anchor to turns after that checkpoint unless everything fits trivially.
  if (lastManualCompactIdx >= 0 && fullTokens > availableForHistory * 0.5) {
    const afterCompact = selectEligibleHistory(params.history.slice(lastManualCompactIdx + 1));
    const epochMsg: ChatMessage = { role: 'user', content: manualCompactContent, cacheBreakpoint: true };
    const tail: ChatMessage[] = afterCompact.map((t) => ({ role: t.role, content: t.content }));
    const est = estimateTokens(manualCompactContent) + tail.reduce((s, m) => s + estimateTokens(m.content) + 8, 0);
    if (est <= availableForHistory) {
      return { messages: [epochMsg, ...tail], compacted: true, compactedTurnCount: Math.max(0, allEligible.length - afterCompact.length), estimatedHistoryTokens: est };
    }
  }

  // Non-destructive re-fitting: when full verbatim history fits under the trigger threshold, send verbatim!
  if (fullTokens <= availableForHistory) {
    return {
      messages: allEligible.map((t) => ({ role: t.role, content: t.content })),
      compacted: false,
      compactedTurnCount: 0,
      estimatedHistoryTokens: fullTokens,
      ...(params.frozenEpoch ? { nextFrozenEpoch: null } : {}),
    };
  }

  // Reuse frozen auto-epoch boundary when tail still fits, preventing per-turn cache busting.
  if (params.frozenEpoch) {
    const tail = allEligible.filter((t, idx) => (t.turnIndex ?? idx) > params.frozenEpoch!.compactedUpToTurnIndex);
    if (tail.length < allEligible.length) {
      const epochMsg: ChatMessage = { role: 'user', content: params.frozenEpoch.blockContent, cacheBreakpoint: true };
      const tailMsgs: ChatMessage[] = tail.map((t) => ({ role: t.role, content: t.content }));
      const est = estimateTokens(params.frozenEpoch.blockContent) + tailMsgs.reduce((s, m) => s + estimateTokens(m.content) + 8, 0);
      if (est <= availableForHistory) {
        return {
          messages: [epochMsg, ...tailMsgs],
          compacted: true,
          compactedTurnCount: params.frozenEpoch.compactedTurnCount,
          estimatedHistoryTokens: est,
          nextFrozenEpoch: params.frozenEpoch,
        };
      }
    }
  }

  // Epoch compaction: fold older turns into a single structured <compacted_history> block and keep recent tail verbatim.
  const keepRecent = Math.min(params.keepRecentTurns ?? 6, Math.max(2, allEligible.length - 1));
  const older = allEligible.slice(0, Math.max(0, allEligible.length - keepRecent));
  const recent = allEligible.slice(older.length);

  const recentBudgetChars = Math.max(2_400, Math.floor(availableForHistory * 0.65 * CHARS_PER_TOKEN));
  const keptRecent: ChatMessage[] = [];
  let remChars = recentBudgetChars;
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const t = recent[i]!;
    if (t.content.length <= remChars) {
      keptRecent.unshift({ role: t.role, content: t.content });
      remChars -= t.content.length;
    } else if (keptRecent.length < 2 && remChars >= 400) {
      keptRecent.unshift({ role: t.role, content: `${t.content.slice(0, remChars - 36).trimEnd()}\n…[truncated for context window]` });
      break;
    } else {
      older.push(t);
    }
  }

  const summaryBudgetChars = Math.max(1_200, Math.min(8_000, Math.floor(availableForHistory * 0.3 * CHARS_PER_TOKEN)));
  const messages: ChatMessage[] = [];
  let nextFrozenEpoch: FrozenCompactionEpoch | undefined;
  if (older.length > 0) {
    const compactedBlock = buildCompactedHistoryBlock({ turns: older, focus: params.focus, maxChars: summaryBudgetChars });
    const cutoffIdx = older.reduce((m, t, idx) => Math.max(m, t.turnIndex ?? idx), -1);
    messages.push({ role: 'user', content: compactedBlock, cacheBreakpoint: true });
    nextFrozenEpoch = { compactedUpToTurnIndex: cutoffIdx, blockContent: compactedBlock, compactedTurnCount: older.length, budgetTriggerTokens: params.budget.compactTriggerTokens };
  }
  messages.push(...keptRecent);
  const estTokens = messages.reduce((sum, m) => sum + estimateTokens(m.content) + 8, 0);

  return {
    messages,
    compacted: older.length > 0,
    compactedTurnCount: older.length,
    estimatedHistoryTokens: estTokens,
    ...(nextFrozenEpoch ? { nextFrozenEpoch } : {}),
  };
}
