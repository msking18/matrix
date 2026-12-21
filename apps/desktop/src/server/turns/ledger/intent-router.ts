/**
 * @fileoverview Hybrid resume-intent classifier for cold-resume projection:
 * Unicode-aware zero-cost fast-path plus optional tiny LLM semantic classifier
 * for non-English, informal, or implicit prompts on cold long chats.
 */
import type { ChatMessage } from '../../../../../../packages/shared-types/src/index.ts';
import type { CacheReason } from './cache-state.ts';
import type { LedgerSegment } from './ledger-schema.ts';

export type ResumeProfile = 'continue' | 'adjacent' | 'unrelated' | 'deep';

const VALID_PROFILES = new Set<ResumeProfile>(['continue', 'adjacent', 'unrelated', 'deep']);

const DEEP_RE = /\b(re-?read|full history|verbatim|earlier in (the|this) chat|previous (plan|spec|discussion|attempt)|quote what|exact (message|error|diff|output)|from the beginning|compare with earlier|scroll back)\b/i;
const CONTINUE_RE = /\b(continue|resume|keep going|go ahead|next step|proceed|finish|fix (that|it|this)|apply (it|that|this)|same (file|bug|task|plan)|also|follow[- ]?up|lgtm|yes|yep|sure|okay|ok|do it|retry|try again)\b/i;
const UNRELATED_RE = /\b(unrelated|different topic|new topic|quick question|separate question|side quest|by the way|btw|ignore (that|previous|above)|forget (that|previous))\b/i;

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const WORD_RE = /[\p{L}\p{M}\p{N}_/-]+/gu;
const ASCII_WORD_RE = /^[a-z0-9_/-]+$/;

/** Unicode-aware tokenizer supporting Latin words, non-Latin scripts, and CJK bigrams. */
export function tokenize(text: string): Set<string> {
  const normalized = text.normalize('NFKC').toLowerCase();
  const tokens = new Set<string>();

  const cjkRuns = normalized.match(CJK_RE) ?? [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      tokens.add(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i++) {
      tokens.add(run.slice(i, i + 2));
    }
  }

  const words = normalized.match(WORD_RE) ?? [];
  for (const w of words) {
    if (CJK_RE.test(w)) {
      CJK_RE.lastIndex = 0;
      continue;
    }
    CJK_RE.lastIndex = 0;
    const minLen = ASCII_WORD_RE.test(w) ? 4 : 2;
    if (w.length >= minLen) tokens.add(w);
  }
  return tokens;
}

function hasLexicalOverlap(promptTokens: Set<string>, text: string): boolean {
  if (promptTokens.size === 0 || !text) return false;
  const targetTokens = tokenize(text);
  let hits = 0;
  for (const tok of promptTokens) {
    if (targetTokens.has(tok)) hits += 1;
    if (hits >= 2) return true;
  }
  return false;
}

/**
 * Zero-cost Unicode-aware heuristic fast-path.
 * - Model/role swaps ALWAYS return `'continue'` so the new model inherits active state.
 * - Ambiguous short prompts bias toward `'continue'` (never drop needed context).
 */
export function classifyResumeIntent(params: {
  prompt: string;
  cacheReason: CacheReason;
  currentTask?: string;
  recentSegments?: readonly LedgerSegment[];
}): ResumeProfile {
  if (params.cacheReason === 'model_swap' || params.cacheReason === 'role_swap') {
    return 'continue';
  }
  const text = params.prompt.trim();
  if (!text) return 'continue';
  if (DEEP_RE.test(text)) return 'deep';
  if (CONTINUE_RE.test(text)) return 'continue';

  const promptTokens = tokenize(text);
  const taskOverlap = hasLexicalOverlap(promptTokens, params.currentTask ?? '');
  if (taskOverlap) return 'continue';

  const segOverlap = (params.recentSegments ?? []).some(
    (s) => hasLexicalOverlap(promptTokens, `${s.topic} ${s.summary}`),
  );
  if (segOverlap) return 'adjacent';

  if (UNRELATED_RE.test(text)) return 'unrelated';

  // Bias toward 'continue' for short/ambiguous follow-ups.
  return promptTokens.size <= 6 ? 'continue' : 'adjacent';
}

function buildClassifierMessages(params: {
  prompt: string;
  currentTask?: string;
  recentSegments?: readonly LedgerSegment[];
}): ChatMessage[] {
  const segLines = (params.recentSegments ?? [])
    .slice(-6)
    .map((s) => `- Turns ${s.turnStart}-${s.turnEnd}: ${s.topic.replace(/\s+/g, ' ').trim().slice(0, 120)}`);
  const userLines = [
    `Current task: ${(params.currentTask || '(none)').replace(/\s+/g, ' ').trim().slice(0, 240)}`,
    ...(segLines.length > 0 ? ['Recent segments:', ...segLines] : ['Recent segments: (none)']),
    `New user message: ${params.prompt.trim().slice(0, 600)}`,
  ];
  return [
    {
      role: 'system',
      content: [
        'Classify how the user message (in any language, register, or slang) relates to the existing chat session.',
        'Respond with ONLY a single JSON object: {"profile":"continue"|"adjacent"|"unrelated"|"deep"}.',
        '- continue: follows up on current task, says yes/ok/fix it/proceed, or refers to recent turn.',
        '- adjacent: relates to an earlier segment topic rather than the immediate current task.',
        '- unrelated: explicitly starts a separate/new unrelated topic.',
        '- deep: asks for verbatim quotes, exact earlier outputs/diffs, or full history review.',
        'When unsure, choose "continue".',
      ].join('\n'),
    },
    { role: 'user', content: userLines.join('\n') },
  ];
}

function parseProfileResponse(raw: string): ResumeProfile | null {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    const parsed = JSON.parse(cleaned) as { profile?: unknown };
    if (typeof parsed?.profile === 'string' && VALID_PROFILES.has(parsed.profile as ResumeProfile)) {
      return parsed.profile as ResumeProfile;
    }
  } catch { /* fall back to word match */ }
  const match = cleaned.toLowerCase().match(/\b(continue|adjacent|unrelated|deep)\b/);
  return match ? (match[1] as ResumeProfile) : null;
}

/**
 * Hybrid semantic intent classifier using a tiny LLM call with a strict timeout.
 * Always returns `{ profile: 'continue', source: 'heuristic' }` on model/role swaps,
 * and falls back silently to the Unicode heuristic on timeout, error, or invalid output.
 */
export async function classifyResumeIntentSemantic(params: {
  prompt: string;
  cacheReason: CacheReason;
  currentTask?: string;
  recentSegments?: readonly LedgerSegment[];
  classifyWithLlm?: (messages: ChatMessage[], signal: AbortSignal) => Promise<string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ profile: ResumeProfile; source: 'semantic' | 'heuristic' }> {
  if (params.cacheReason === 'model_swap' || params.cacheReason === 'role_swap' || !params.prompt.trim()) {
    return { profile: 'continue', source: 'heuristic' };
  }
  const heuristic = classifyResumeIntent(params);
  if (!params.classifyWithLlm) {
    return { profile: heuristic, source: 'heuristic' };
  }

  const timeoutMs = Math.max(200, Math.min(10_000, params.timeoutMs ?? 2500));
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(params.signal?.reason);
  if (params.signal) {
    if (params.signal.aborted) return { profile: heuristic, source: 'heuristic' };
    params.signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(new Error('Intent classifier timeout')), timeoutMs);
  try {
    const messages = buildClassifierMessages(params);
    const raw = await params.classifyWithLlm(messages, controller.signal);
    const parsed = parseProfileResponse(raw);
    return parsed ? { profile: parsed, source: 'semantic' } : { profile: heuristic, source: 'heuristic' };
  } catch {
    return { profile: heuristic, source: 'heuristic' };
  } finally {
    clearTimeout(timer);
    if (params.signal) params.signal.removeEventListener('abort', onParentAbort);
  }
}
