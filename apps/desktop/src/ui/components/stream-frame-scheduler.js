/** @fileoverview Frame-coalesced render scheduler and smooth thought-stream pacer. */

/**
 * Coalesces rapid `schedule()` calls into at most one `renderFn()` per animation frame
 * (or `minIntervalMs` window). `minIntervalMs` may be a function returning the current interval,
 * letting callers back off as work per frame grows. Falls back to synchronous execution in non-browser tests.
 */
export function createStreamFrameScheduler(renderFn, minIntervalMs = 32) {
  let dirty = false, rafId = 0, timerId = 0, lastRun = 0;
  const canRaf = typeof requestAnimationFrame === 'function';
  const cancel = () => {
    dirty = false;
    if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
    if (timerId) clearTimeout(timerId);
    rafId = 0; timerId = 0;
  };
  const run = () => {
    rafId = 0; timerId = 0;
    if (!dirty) return;
    dirty = false;
    lastRun = typeof performance !== 'undefined' ? performance.now() : Date.now();
    renderFn();
  };
  const queue = () => {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const interval = typeof minIntervalMs === 'function' ? minIntervalMs() : minIntervalMs;
    const wait = Math.max(0, interval - (now - lastRun));
    if (wait > 4) {
      timerId = setTimeout(() => { timerId = 0; rafId = requestAnimationFrame(run); }, wait);
    } else {
      rafId = requestAnimationFrame(run);
    }
  };
  const schedule = () => {
    dirty = true;
    if (!canRaf) { run(); return; }
    if (!rafId && !timerId) queue();
  };
  const flush = () => {
    if (!dirty) { cancel(); return; }
    cancel();
    dirty = true;
    run();
  };
  return { schedule, flush, cancel, canRaf };
}

/**
 * Slices a word-boundary-aligned chunk from `text` targeting `budget` characters
 * so paced thinking text unfolds smoothly without splitting words mid-letter.
 */
export function snapThoughtSlice(text, budget) {
  if (!text || text.length <= budget) return text || '';
  const maxLook = Math.min(text.length, budget + 14);
  for (let i = budget; i < maxLook; i += 1) {
    if (/\s/.test(text[i])) return text.slice(0, i + 1);
  }
  const minLook = Math.max(1, budget - 8);
  for (let i = budget; i >= minLook; i -= 1) {
    if (/\s/.test(text[i])) return text.slice(0, i + 1);
  }
  return text.slice(0, budget);
}

/**
 * Buffers fast reasoning bursts (e.g., Groq ~300 tok/s) and reveals them at a
 * readable cadence without delaying the main answer stream.
 * Drains synchronously in non-browser environments where `requestAnimationFrame` is absent.
 */
export function createThoughtPacer(opts = {}) {
  const baseCps = opts.baseCharsPerSec ?? 220;
  const maxCps = opts.maxCharsPerSec ?? 1400;
  const canRaf = typeof opts.canRaf === 'boolean' ? opts.canRaf : typeof requestAnimationFrame === 'function';
  let queue = '';
  let lastTickMs = 0;

  const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

  return {
    canPace: canRaf,
    hasPending: () => queue.length > 0,
    pendingLength: () => queue.length,
    enqueue(text) {
      if (!text) return;
      if (!queue) lastTickMs = nowMs();
      queue += String(text);
    },
    /** Pops the next readable slice based on elapsed wall time (or all text if non-rAF / immediate). */
    takeNext(immediate = false) {
      if (!queue) return '';
      if (immediate || !canRaf) {
        const all = queue;
        queue = '';
        return all;
      }
      const now = nowMs();
      const dt = Math.max(16, Math.min(120, lastTickMs ? now - lastTickMs : 32));
      lastTickMs = now;
      const backlogBoost = queue.length > 900 ? (queue.length - 900) * 0.45 : 0;
      const cps = Math.min(maxCps, baseCps + backlogBoost);
      const budget = Math.max(4, Math.round((cps * dt) / 1000));
      const chunk = snapThoughtSlice(queue, budget);
      queue = queue.slice(chunk.length);
      return chunk;
    },
    clear() {
      queue = '';
      lastTickMs = 0;
    },
  };
}
