/**
 * @fileoverview Streaming filter that extracts `<phase>...</phase>` markers (for grouped UI steps)
 * and stray `<think>...</think>` blocks emitted inside assistant `content` (e.g. DeepSeek/OpenRouter),
 * handling partial tags split across SSE chunk boundaries.
 */

export interface StreamTagFilterResult {
  text: string;
  thoughts: string[];
  phases: string[];
}

export interface TurnStreamTagFilter {
  push(chunk: string): StreamTagFilterResult;
  flush(): StreamTagFilterResult;
}

const MAX_PHASE_LEN = 120;
const PHASE_TAG_RE = /<phase>([\s\S]*?)<\/phase>/gi;

/** Removes all `<phase>...</phase>` markers from stored/display text (and trims collapsed gaps). */
export function stripPhaseMarkers(text: string): string {
  if (!text || !text.toLowerCase().includes('<phase')) return text;
  return text.replace(PHASE_TAG_RE, '').replace(/\n{3,}/g, '\n\n').trim();
}

const OPEN_TAGS: ReadonlyArray<{ name: 'phase' | 'think'; open: string; close: string }> = [
  { name: 'phase', open: '<phase>', close: '</phase>' },
  { name: 'think', open: '<think>', close: '</think>' },
];

function findEarliestOpen(lower: string): { name: 'phase' | 'think'; idx: number; open: string; close: string } | null {
  let best: { name: 'phase' | 'think'; idx: number; open: string; close: string } | null = null;
  for (const tag of OPEN_TAGS) {
    const idx = lower.indexOf(tag.open);
    if (idx >= 0 && (!best || idx < best.idx)) best = { ...tag, idx };
  }
  return best;
}

function longestPartialSuffix(lower: string, needles: string[]): number {
  let maxLen = 0;
  for (const needle of needles) {
    const limit = Math.min(lower.length, needle.length - 1);
    for (let len = limit; len > maxLen; len -= 1) {
      if (lower.endsWith(needle.slice(0, len))) {
        maxLen = len;
        break;
      }
    }
  }
  return maxLen;
}

/**
 * Creates a stateful per-step streaming tag filter.
 * - `<phase>...</phase>` -> emitted in `phases` (trimmed, max 120 chars), stripped from `text`.
 * - `<think>...</think>` -> emitted in `thoughts`, stripped from `text`.
 */
export function createTurnStreamTagFilter(): TurnStreamTagFilter {
  let buf = '';
  let activeTag: { name: 'phase' | 'think'; close: string } | null = null;

  const drain = (isFlush: boolean): StreamTagFilterResult => {
    let text = '';
    const thoughts: string[] = [];
    const phases: string[] = [];

    while (buf.length > 0) {
      const lower = buf.toLowerCase();
      if (activeTag) {
        const closeIdx = lower.indexOf(activeTag.close);
        if (closeIdx >= 0) {
          const inner = buf.slice(0, closeIdx);
          if (activeTag.name === 'phase') {
            const clean = inner.replace(/\s+/g, ' ').trim().slice(0, MAX_PHASE_LEN);
            if (clean) phases.push(clean);
          } else if (inner) {
            thoughts.push(inner);
          }
          buf = buf.slice(closeIdx + activeTag.close.length);
          activeTag = null;
          continue;
        }
        if (isFlush) {
          const inner = buf;
          buf = '';
          if (activeTag.name === 'phase') {
            const clean = inner.replace(/\s+/g, ' ').trim().slice(0, MAX_PHASE_LEN);
            if (clean) phases.push(clean);
          } else if (inner) {
            thoughts.push(inner);
          }
          activeTag = null;
          break;
        }
        const hold = longestPartialSuffix(lower, [activeTag.close]);
        const safeLen = buf.length - hold;
        if (safeLen > 0) {
          if (activeTag.name === 'think') {
            thoughts.push(buf.slice(0, safeLen));
            buf = buf.slice(safeLen);
          }
        }
        break;
      }

      const open = findEarliestOpen(lower);
      if (open) {
        if (open.idx > 0) text += buf.slice(0, open.idx);
        buf = buf.slice(open.idx + open.open.length);
        activeTag = { name: open.name, close: open.close };
        continue;
      }

      if (isFlush) {
        text += buf;
        buf = '';
        break;
      }
      const hold = longestPartialSuffix(lower, OPEN_TAGS.map((t) => t.open));
      if (hold > 0) {
        text += buf.slice(0, buf.length - hold);
        buf = buf.slice(buf.length - hold);
      } else {
        text += buf;
        buf = '';
      }
      break;
    }

    return { text, thoughts, phases };
  };

  return {
    push(chunk: string): StreamTagFilterResult {
      if (!chunk) return { text: '', thoughts: [], phases: [] };
      buf += chunk;
      return drain(false);
    },
    flush(): StreamTagFilterResult {
      return drain(true);
    },
  };
}
