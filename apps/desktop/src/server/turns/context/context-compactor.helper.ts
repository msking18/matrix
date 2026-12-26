/**
 * @fileoverview Sliding tool-observation masking, rolling cache breakpoints, and
 * small-context-window Cognitive Handoff compaction for live agent loops.
 */
import type { ChatMessage } from '../../../../../../packages/shared-types/src/index.ts';
import { compactMessagesForTargetWindow, compileCognitiveHandoff } from '../../../../../../packages/memory-bridge/src/index.ts';

function isToolErrorOutput(content: string): boolean {
  const trimmed = content.trimStart();
  if (/^Error(?:\s*\[|:)/i.test(trimmed)) return true;
  if (trimmed.startsWith('{')) {
    try { return (JSON.parse(trimmed) as { ok?: unknown }).ok === false; } catch { return false; }
  }
  return false;
}

function extractCallTarget(args?: Record<string, unknown>): string {
  if (!args) return '';
  const raw = args.filePath ?? args.path ?? args.command ?? args.query ?? args.name ?? args.task ?? '';
  return typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 80) : '';
}

/** Compacts oversized history into a `<MATRIX_COGNITIVE_HANDOFF>` when targeting <=32k context windows. */
export function applySmallWindowCompaction(
  messages: ChatMessage[],
  opts: { contextWindow?: number; modelId: string; title?: string; prompt: string },
): ChatMessage[] {
  if (!opts.contextWindow || opts.contextWindow <= 0 || opts.contextWindow > 32_768) return messages;
  const packet = compileCognitiveHandoff({
    activeFeatureGoal: opts.title?.trim() || 'Active conversation turn',
    previousModelId: opts.modelId, nextModelId: opts.modelId,
    handoffReason: `Target contextWindow (${opts.contextWindow}) <= 32768`,
    architectureNodes: [], dirtyFiles: [], fileMemories: [], deadEnds: [],
    nextMicroTask: opts.prompt.trim().slice(0, 200),
  });
  return compactMessagesForTargetWindow(messages, opts.contextWindow, packet).messages;
}

const IMAGE_MASK_NOTE = '\n[Earlier image attachment(s) omitted from subsequent tool steps to save bandwidth]';
const NEVER_MASK_TOOLS = new Set<string>(['load_skill']);

interface WireAttachmentLike {
  kind?: string;
  mimeType?: string;
  contentBase64?: string;
}

function hasImageBase64Attachment(message: ChatMessage): boolean {
  const atts = (message as { attachments?: ReadonlyArray<WireAttachmentLike> }).attachments;
  if (!Array.isArray(atts) || atts.length === 0) return false;
  return atts.some(
    (a) => Boolean(a?.contentBase64) && (a.kind === 'image' || /^image\//i.test(a.mimeType ?? '')),
  );
}

/**
 * Masks bulky non-error `role: 'tool'` outputs older than `keepRecentToolSteps` rounds into
 * 1-line receipts once total history exceeds `maskThresholdChars` (optionally quantized to
 * `maskBatchStride` rounds to preserve prefix KV-cache), omits earlier base64 image
 * attachments after >= 2 tool rounds when masking is active, and sets up to 4 rolling
 * `cacheBreakpoint: true` markers (`system`, `pastTail`, `currentUser`, `lastTool`).
 */
export function buildStepWireMessages(
  messages: ChatMessage[],
  opts?: {
    keepRecentToolSteps?: number;
    minMaskChars?: number;
    maskThresholdChars?: number;
    maskBatchStride?: number;
  },
): ChatMessage[] {
  const keepRecent = opts?.keepRecentToolSteps ?? 3;
  const minMaskChars = opts?.minMaskChars ?? 600;
  const maskThresholdChars = opts?.maskThresholdChars ?? 0;
  const maskBatchStride = Math.max(1, Math.floor(opts?.maskBatchStride ?? 1));
  const callMeta = new Map<string, { round: number; target: string }>();
  const roundsAtIdx = new Array<number>(messages.length);
  const sysIdx = messages[0]?.role === 'system' ? 0 : -1;
  let totalRounds = 0;
  let currentUserIdx = -1;
  let totalChars = 0;

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    totalChars += m.content?.length ?? 0;
    if (m.role === 'user' && totalRounds === 0) currentUserIdx = i;
    if (m.role === 'assistant' && m.toolCalls?.length) {
      totalRounds += 1;
      for (const tc of m.toolCalls) {
        callMeta.set(tc.id, { round: totalRounds, target: extractCallTarget(tc.arguments) });
      }
    }
    roundsAtIdx[i] = totalRounds;
  }

  const pastTailIdx = currentUserIdx > (sysIdx >= 0 ? 1 : 0) ? currentUserIdx - 1 : -1;
  const rawCutoff = totalRounds > keepRecent ? totalRounds - keepRecent : 0;
  const shouldStripImages = maskThresholdChars === 0 || totalChars > maskThresholdChars;
  const maskCutoffRound = totalChars > maskThresholdChars
    ? (maskBatchStride > 1 ? Math.floor(rawCutoff / maskBatchStride) * maskBatchStride : rawCutoff)
    : 0;

  let lastToolIdx = -1;
  const out: ChatMessage[] = messages.map((m, i) => {
    const base: ChatMessage = { ...m };
    delete base.cacheBreakpoint;
    if (i === sysIdx || (pastTailIdx > sysIdx && i === pastTailIdx && pastTailIdx !== currentUserIdx) || i === currentUserIdx) {
      base.cacheBreakpoint = true;
    }
    if (shouldStripImages && base.role === 'user' && totalRounds - (roundsAtIdx[i] ?? 0) >= 2 && hasImageBase64Attachment(base)) {
      delete (base as { attachments?: unknown }).attachments;
      if (!base.content.includes(IMAGE_MASK_NOTE.trim())) base.content = `${base.content}${IMAGE_MASK_NOTE}`;
    }
    if (base.role !== 'tool') return base;

    lastToolIdx = i;
    const meta = base.toolCallId ? callMeta.get(base.toolCallId) : undefined;
    const round = meta?.round ?? totalRounds;
    const isOldRound = maskCutoffRound > 0 && round <= maskCutoffRound;
    const isExemptTool = Boolean(base.toolName && NEVER_MASK_TOOLS.has(base.toolName));
    if (isOldRound && !isExemptTool && base.content.length > minMaskChars && !isToolErrorOutput(base.content)) {
      const lineCount = base.content.split(/\r?\n/).length;
      const target = meta?.target ? ` ${meta.target}` : '';
      base.content = `[${base.toolName ?? 'tool'}${target} — ${lineCount} lines (${base.content.length} chars) inspected in step ${round}; re-run tool if exact lines are needed]`;
    }
    return base;
  });

  if (lastToolIdx >= 0 && out[lastToolIdx]) out[lastToolIdx] = { ...out[lastToolIdx]!, cacheBreakpoint: true };
  return out;
}
