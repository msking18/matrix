/**
 * @fileoverview Token-budgeted chat history trimming and HTTP 413 / TPM-limit
 * recovery helpers for `AgentTurnRunner`.
 */
import type { ChatMessage, ProviderId } from '../../../../../../packages/shared-types/src/index.ts';
import type { PersistedTurnView, StartTurnInput } from '../../../ipc/harness-contracts.ts';

/** Returns a proactive historical character ceiling to avoid hitting provider TPM limits. */
export function resolveProactiveHistoryCharLimit(params: {
  provider: ProviderId;
  isFreeTier: boolean;
}): number {
  if (params.isFreeTier && (params.provider === 'groq' || params.provider === 'cerebras')) {
    return 10_000;
  }
  return 24_000;
}

/** Strips bulky fenced code blocks (>12 lines) and caps older assistant prose to avoid context rot. */
export function compressOlderTurnContent(turn: { role: 'user' | 'assistant'; content: string }): string {
  const stripped = turn.content.replace(/```[\s\S]*?```/g, (block) => {
    const lineCount = block.split(/\r?\n/).length;
    return lineCount > 14 ? `\`[code block (${lineCount - 2} lines) omitted from older turn — read workspace file for current state]\`` : block;
  });
  if (turn.role === 'assistant' && stripped.length > 2400) {
    return `${stripped.slice(0, 2360).trimEnd()}\n…[older reply condensed for token budget]`;
  }
  return stripped;
}

/** Keeps newest turns first within `maxChars`, compressing turns older than `verbatimRecentCount` (default 4). */
export function trimHistoryToCharBudget(
  turns: Array<{ role: 'user' | 'assistant'; content: string }>,
  maxChars: number,
  verbatimRecentCount = 4,
): ChatMessage[] {
  if (!turns.length || maxChars <= 0) return [];
  const kept: ChatMessage[] = [];
  let remaining = maxChars;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const t = turns[i]!;
    const content = i < turns.length - verbatimRecentCount ? compressOlderTurnContent(t) : t.content;
    if (content.length <= remaining) {
      kept.unshift({ role: t.role, content });
      remaining -= content.length;
    } else if (remaining >= 400 && i >= turns.length - 2) {
      kept.unshift({
        role: t.role,
        content: `${content.slice(0, remaining - 36).trimEnd()}\n…[truncated for token budget]`,
      });
      break;
    } else {
      break;
    }
  }
  return kept;
}

/** Detects provider HTTP 413 / request-too-large / TPM-limit errors and parses the token limit. */
export function parsePayloadTooLargeError(err: unknown): { matched: boolean; limitTokens?: number } {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const matched =
    /\bHTTP\s+413\b/i.test(msg)
    || /request too large|payload too large|entity too large/i.test(msg)
    || /tokens per minute \(TPM\):\s*Limit\s+\d/i.test(msg);
  if (!matched) return { matched: false };
  const limRaw = msg.match(/Limit\s+(\d+(?:,\d{3})*)/i)?.[1]?.replace(/,/g, '');
  const limitTokens = limRaw ? Number(limRaw) : undefined;
  return {
    matched: true,
    ...(limitTokens && Number.isFinite(limitTokens) ? { limitTokens } : {}),
  };
}

/** Computes shrunk `{ maxRulesChars, maxHistoryChars, maxFolderContextChars, keepTools }` budgets for an HTTP 413 retry. */
export function computeRetryBudgets(params: {
  input: StartTurnInput;
  limitTokens?: number;
  sysLen: number;
  toolsActive: boolean;
}): { maxRulesChars: number; maxHistoryChars: number; maxFolderContextChars: number; keepTools: boolean } {
  const promptLen = params.input.prompt?.trim().length ?? 0;
  const totalBudgetChars = params.limitTokens
    ? Math.max(2000, Math.floor(params.limitTokens * 1.9))
    : 8000;
  const maxRulesChars = Math.max(800, Math.min(2400, Math.floor(totalBudgetChars * 0.25)));
  const maxFolderContextChars = Math.max(1200, Math.min(6000, Math.floor(totalBudgetChars * 0.4)));
  const reserveSysAndPrompt = Math.min(params.sysLen, maxRulesChars + 800) + promptLen;
  const remaining = Math.max(0, totalBudgetChars - reserveSysAndPrompt);
  const keepTools =
    params.toolsActive
    && (params.input.mode === 'project' || remaining >= 2500 || Boolean(params.input.attachments?.length || params.input.skillNames?.length));
  const maxHistoryChars = Math.min(4000, Math.max(0, keepTools ? remaining - 1500 : remaining));
  const maxHandoffChars = Math.min(600, Math.max(240, Math.floor(totalBudgetChars * 0.1)));
  return { maxRulesChars, maxHistoryChars, maxFolderContextChars, maxHandoffChars, keepTools };
}

/** Filters valid historical turns eligible for `buildAgentMessages`. */
export function selectEligibleHistory(history: PersistedTurnView[]): Array<{ role: 'user' | 'assistant'; content: string; createdAt?: string; turnIndex?: number }> {
  return history
    .filter((t): t is PersistedTurnView & { role: 'user' | 'assistant' } =>
      (t.role === 'user' || t.role === 'assistant')
      && Boolean(t.content.trim())
      && t.status !== 'STREAMING'
      && t.status !== 'WARNING'
      && t.status !== 'FAILED'
      && (t.status !== 'ABORTED' || t.role === 'assistant'))
    .map((t) => (t.status === 'ABORTED' && t.role === 'assistant'
      ? { role: t.role, content: `${t.content.trimEnd()}\n\n[Interrupted by user before completion]`, createdAt: t.createdAt, turnIndex: t.turnIndex }
      : { role: t.role, content: t.content, createdAt: t.createdAt, turnIndex: t.turnIndex }));
}

/**
 * Builds bounded chat history with Turn-0 Origin Goal pinning (>8 turns) and chronological
 * role-alternation-safe cached `<prior_branch_context>` placement.
 */
export function buildBoundedHistoryWithAnchors(params: {
  history: PersistedTurnView[];
  maxHistoryChars?: number;
  priorBranchContext?: string | null;
  priorBranchUpdatedAt?: string;
  maxHandoffChars?: number;
}): { past: ChatMessage[]; pendingUserHandoff: string } {
  const allEligible = selectEligibleHistory(params.history);
  const droppedFirstUser = allEligible.length > 8 ? allEligible.find((t) => t.role === 'user')?.content?.trim() : undefined;
  const recent = allEligible.slice(-8);
  const rawPast: ChatMessage[] = params.maxHistoryChars !== undefined
    ? trimHistoryToCharBudget(recent, params.maxHistoryChars)
    : recent.map((t, i) => ({ role: t.role, content: i < recent.length - 4 ? compressOlderTurnContent(t) : t.content }));

  if (droppedFirstUser && rawPast.length > 0) {
    const goal = droppedFirstUser.replace(/\s+/g, ' ').slice(0, 400);
    rawPast[0] = { ...rawPast[0]!, content: `[Origin Goal]: ${goal}\n\n${rawPast[0]!.content}` };
  }

  const rawHandoff = params.priorBranchContext?.trim() ?? '';
  if (!rawHandoff) return { past: rawPast, pendingUserHandoff: '' };
  const cap = params.maxHandoffChars ?? 1600;
  const handoff = rawHandoff.length <= cap ? rawHandoff : `${rawHandoff.slice(0, Math.max(0, cap - 1)).trimEnd()}…`;

  const anchorIso = params.priorBranchUpdatedAt;
  const recentOffset = recent.length - rawPast.length;
  let targetIdx = -1;
  if (rawPast.length > 0) {
    for (let i = 0; i < rawPast.length; i += 1) {
      if (rawPast[i]!.role !== 'user') continue;
      const srcTurn = recent[recentOffset + i];
      if (!anchorIso || !srcTurn?.createdAt || srcTurn.createdAt >= anchorIso) { targetIdx = i; break; }
    }
  }
  if (targetIdx >= 0) {
    rawPast[targetIdx] = { ...rawPast[targetIdx]!, content: `<prior_branch_context>\n${handoff}\n</prior_branch_context>\n\n${rawPast[targetIdx]!.content}`, cacheBreakpoint: true };
    return { past: rawPast, pendingUserHandoff: '' };
  }
  return { past: rawPast, pendingUserHandoff: `<prior_branch_context>\n${handoff}\n</prior_branch_context>` };
}
