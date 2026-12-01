/**
 * @fileoverview Line-hash contiguous matching, Patience unique-anchor + bounded LCS
 * alignment, surviving-run grouping, and unclaimed gap discovery helpers.
 */

export interface SurvivingRun {
  startNewIdx: number; endNewIdx: number; hashes: string[]; spanIndices: number[];
}

const TRIVIAL_LINE_RE = /^[{}()[\];,\s]*$/;
const EXACT_LCS_CELL_LIMIT = 250_000;
const LOCAL_WINDOW_RADIUS = 64;

/** Finds the closest unclaimed contiguous block matching `spanHashes` in `newHashes`. */
export function findContiguousMatch(
  spanHashes: string[], newHashes: string[], claimed: boolean[], preferredIdx: number,
): number {
  const len = spanHashes.length;
  if (len === 0 || len > newHashes.length) return -1;
  let [bestIdx, bestDist] = [-1, Infinity];
  for (let start = 0; start <= newHashes.length - len; start++) {
    let ok = true;
    for (let k = 0; k < len; k++) {
      if (claimed[start + k] || newHashes[start + k] !== spanHashes[k]) { ok = false; break; }
    }
    if (ok && Math.abs(start - preferredIdx) < bestDist) {
      bestDist = Math.abs(start - preferredIdx);
      bestIdx = start;
    }
  }
  return bestIdx;
}

function computeExactLcs(
  spanHashes: string[], newHashes: string[], unclaimed: number[],
  sStart: number, sEnd: number, uStart: number, uEnd: number,
): Array<[number, number]> {
  const [m, u] = [sEnd - sStart, uEnd - uStart];
  const cols = u + 1;
  const dp = new Int32Array((m + 1) * cols);
  for (let i = m - 1; i >= 0; i--) {
    for (let j = u - 1; j >= 0; j--) {
      dp[i * cols + j] = spanHashes[sStart + i] === newHashes[unclaimed[uStart + j]!]
        ? 1 + dp[(i + 1) * cols + (j + 1)]
        : Math.max(dp[(i + 1) * cols + j], dp[i * cols + (j + 1)]);
    }
  }
  const pairs: Array<[number, number]> = [];
  for (let i = 0, j = 0; i < m && j < u; ) {
    if (spanHashes[sStart + i] === newHashes[unclaimed[uStart + j]!]) pairs.push([sStart + i++, unclaimed[uStart + j++]!]);
    else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) i++;
    else j++;
  }
  return pairs;
}

function findUniqueAnchorsLis(
  spanHashes: string[], newHashes: string[], unclaimed: number[],
  sStart: number, sEnd: number, uStart: number, uEnd: number,
): Array<[number, number]> {
  const [sUnique, uUnique] = [new Map<string, number>(), new Map<string, number>()];
  for (let i = sStart; i < sEnd; i++) sUnique.set(spanHashes[i]!, sUnique.has(spanHashes[i]!) ? -1 : i);
  for (let j = uStart; j < uEnd; j++) { const h = newHashes[unclaimed[j]!]!; uUnique.set(h, uUnique.has(h) ? -1 : j); }
  const anchors: Array<[number, number]> = [];
  for (let i = sStart; i < sEnd; i++) {
    const h = spanHashes[i]!;
    const uPos = sUnique.get(h) === i ? uUnique.get(h) : undefined;
    if (uPos !== undefined && uPos >= 0) anchors.push([i, uPos]);
  }
  if (anchors.length === 0) return [];
  const tails: number[] = [];
  const prev = new Int32Array(anchors.length).fill(-1);
  for (let i = 0; i < anchors.length; i++) {
    const uPos = anchors[i]![1];
    let [lo, hi] = [0, tails.length];
    while (lo < hi) { const mid = (lo + hi) >> 1; if (anchors[tails[mid]!]![1] < uPos) lo = mid + 1; else hi = mid; }
    if (lo > 0) prev[i] = tails[lo - 1]!;
    tails[lo] = i;
  }
  const lis: Array<[number, number]> = [];
  for (let idx = tails[tails.length - 1]!; idx !== -1; idx = prev[idx]!) lis.push(anchors[idx]!);
  return lis.reverse();
}

function boundedWindowMatch(
  spanHashes: string[], newHashes: string[], unclaimed: number[],
  sStart: number, sEnd: number, uStart: number, uEnd: number,
): Array<[number, number]> {
  const posMap = new Map<string, number[]>();
  for (let j = uStart; j < uEnd; j++) {
    const h = newHashes[unclaimed[j]!]!;
    const arr = posMap.get(h) ?? [];
    arr.push(j);
    posMap.set(h, arr);
  }
  const [sLen, uLen] = [sEnd - sStart, uEnd - uStart];
  const pairs: Array<[number, number]> = [];
  for (let i = sStart, floor = uStart - 1; i < sEnd; i++) {
    const positions = posMap.get(spanHashes[i]!);
    if (!positions) continue;
    const expected = uStart + Math.floor(((i - sStart) * uLen) / sLen);
    const minPos = Math.max(floor + 1, expected - LOCAL_WINDOW_RADIUS);
    const maxPos = Math.min(uEnd - 1, expected + LOCAL_WINDOW_RADIUS);
    let [lo, hi] = [0, positions.length];
    while (lo < hi) { const mid = (lo + hi) >> 1; if (positions[mid]! < minPos) lo = mid + 1; else hi = mid; }
    const found = positions[lo];
    if (found !== undefined && found <= maxPos) { pairs.push([i, unclaimed[found]!]); floor = found; }
  }
  return pairs;
}

function patienceMatch(
  spanHashes: string[], newHashes: string[], unclaimed: number[],
  sStart: number, sEnd: number, uStart: number, uEnd: number,
): Array<[number, number]> {
  const [prefix, suffix]: [Array<[number, number]>, Array<[number, number]>] = [[], []];
  while (sStart < sEnd && uStart < uEnd && spanHashes[sStart] === newHashes[unclaimed[uStart]!]) {
    prefix.push([sStart++, unclaimed[uStart++]!]);
  }
  while (sStart < sEnd && uStart < uEnd && spanHashes[sEnd - 1] === newHashes[unclaimed[uEnd - 1]!]) {
    suffix.push([--sEnd, unclaimed[--uEnd]!]);
  }
  suffix.reverse();
  const [m, u] = [sEnd - sStart, uEnd - uStart];
  if (m === 0 || u === 0) return [...prefix, ...suffix];
  if (m * u <= EXACT_LCS_CELL_LIMIT) {
    return [...prefix, ...computeExactLcs(spanHashes, newHashes, unclaimed, sStart, sEnd, uStart, uEnd), ...suffix];
  }
  const anchors = findUniqueAnchorsLis(spanHashes, newHashes, unclaimed, sStart, sEnd, uStart, uEnd);
  if (anchors.length === 0) {
    return [...prefix, ...boundedWindowMatch(spanHashes, newHashes, unclaimed, sStart, sEnd, uStart, uEnd), ...suffix];
  }
  const mid: Array<[number, number]> = [];
  let [curS, curU] = [sStart, uStart];
  for (const [aS, aU] of anchors) {
    if (aS > curS && aU > curU) mid.push(...patienceMatch(spanHashes, newHashes, unclaimed, curS, aS, curU, aU));
    mid.push([aS, unclaimed[aU]!]);
    curS = aS + 1;
    curU = aU + 1;
  }
  if (curS < sEnd && curU < uEnd) mid.push(...patienceMatch(spanHashes, newHashes, unclaimed, curS, sEnd, curU, uEnd));
  return [...prefix, ...mid, ...suffix];
}

/** Computes matched `(spanIdx, newIdx)` line pairs via Patience unique anchors + exact/bounded LCS. */
export function computeLcsLineMatches(
  spanHashes: string[], newHashes: string[], unclaimed: number[],
): Array<[number, number]> {
  if (spanHashes.length === 0 || unclaimed.length === 0) return [];
  return patienceMatch(spanHashes, newHashes, unclaimed, 0, spanHashes.length, 0, unclaimed.length);
}

/** Groups non-trivial surviving contiguous runs from LCS line matches. */
export function groupSurvivingRuns(
  spanHashes: string[], newHashes: string[], newLines: string[], claimed: boolean[],
): SurvivingRun[] {
  const unclaimed = newHashes.map((_, i) => i).filter((i) => !claimed[i]);
  const runs: SurvivingRun[] = [];
  for (const [spanIdx, newIdx] of computeLcsLineMatches(spanHashes, newHashes, unclaimed)) {
    const prev = runs[runs.length - 1];
    if (prev && newIdx === prev.endNewIdx + 1 && spanIdx === prev.spanIndices[prev.spanIndices.length - 1]! + 1) {
      prev.endNewIdx = newIdx; prev.hashes.push(spanHashes[spanIdx]!); prev.spanIndices.push(spanIdx);
    } else {
      runs.push({ startNewIdx: newIdx, endNewIdx: newIdx, hashes: [spanHashes[spanIdx]!], spanIndices: [spanIdx] });
    }
  }
  return runs.filter((r) => r.hashes.length > 1 || !TRIVIAL_LINE_RE.test(newLines[r.startNewIdx]!));
}

/** Finds non-whitespace contiguous gaps of unclaimed lines in the edited file. */
export function findUnclaimedGaps(newLines: string[], claimed: boolean[]): Array<{ start: number; end: number }> {
  const gaps: Array<{ start: number; end: number }> = [];
  for (let i = 0, gapStart = -1; i <= newLines.length; i++) {
    const unclaimed = i < newLines.length && !claimed[i];
    if (unclaimed && gapStart === -1) gapStart = i;
    else if (!unclaimed && gapStart !== -1) {
      if (newLines.slice(gapStart, i).some((l) => l.trim().length > 0)) gaps.push({ start: gapStart, end: i - 1 });
      gapStart = -1;
    }
  }
  return gaps;
}
