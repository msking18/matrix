/**
 * @fileoverview Timeframe filtering helpers for FinOps usage ledger rows and
 * provenance spans (`apps/desktop`, ADR D14).
 */

import type { ProvenanceSpanRecord, UsageLedgerRecord } from '../../../../../packages/shared-types/src/index.ts';
import type { FinOpsTimeframe } from '../../ipc/harness-contracts.ts';

/** Filtered usage rows and provenance spans matching a FinOps timeframe window. */
export interface ScopedFinOpsInputs {
  usageRows: UsageLedgerRecord[];
  provenanceSpans: ProvenanceSpanRecord[];
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function parseAnchorMs(dateDay: string, timeframe: FinOpsTimeframe, nowIso?: string): number {
  if (nowIso) {
    const parsed = Date.parse(nowIso);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (timeframe === 'live') return Date.now();
  const dayEnd = dateDay ? Date.parse(`${dateDay}T23:59:59.999Z`) : NaN;
  return Number.isFinite(dayEnd) ? dayEnd : Date.now();
}

function isWithinTrailingMs(isoTimestamp: string, anchorMs: number, windowMs: number): boolean {
  const ts = Date.parse(isoTimestamp);
  return Number.isFinite(ts) && ts >= anchorMs - windowMs && ts <= anchorMs;
}

/**
 * Filters usage ledger rows and provenance spans according to the active FinOps timeframe.
 * Returns original arrays untouched when `timeframe` is `undefined` or `'all'`.
 */
/** Single bucket point in the FinOps spend/token velocity time-series chart. */
export interface FinOpsSpendPoint {
  label: string;
  spendUsd: number;
  tokens: number;
}

/**
 * Aggregates scoped usage ledger rows into chronologically sorted time-series buckets
 * (`HH:00` for `live`/`today`, `YYYY-MM-DD` for `7d`/`30d`/`all`) for FinOps charts.
 */
export function buildFinOpsSpendSeries(
  usageRows: UsageLedgerRecord[],
  timeframe?: FinOpsTimeframe,
  tzOffsetMinutes = 0,
): FinOpsSpendPoint[] {
  const hourly = timeframe === 'live' || timeframe === 'today';
  const liveCrossDay = timeframe === 'live';
  const buckets = new Map<string, { spendUsd: number; tokens: number }>();
  const shiftMs = Number.isFinite(tzOffsetMinutes) ? tzOffsetMinutes * 60_000 : 0;
  for (const row of usageRows) {
    const parsedMs = row.timestamp ? Date.parse(row.timestamp) : NaN;
    const shiftedIso = Number.isFinite(parsedMs) ? new Date(parsedMs - shiftMs).toISOString() : null;
    const day = shiftedIso ? shiftedIso.slice(0, 10) : (row.dateDay || '1970-01-01');
    const hour = shiftedIso ? shiftedIso.slice(11, 13) : (row.timestamp?.slice(11, 13) || '00');
    const key = liveCrossDay ? `${day}T${hour}:00` : hourly ? `${hour}:00` : day;
    const cur = buckets.get(key) ?? { spendUsd: 0, tokens: 0 };
    cur.spendUsd += Math.max(0, row.costUsd);
    cur.tokens += Math.max(0, row.totalTokens);
    buckets.set(key, cur);
  }
  const sorted = Array.from(buckets.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([label, v]) => ({ label, spendUsd: Math.round(v.spendUsd * 1e10) / 1e10, tokens: v.tokens }));
  if (liveCrossDay) {
    const days = new Set(sorted.map((p) => p.label.slice(0, 10)));
    const fmt = (k: string) => (days.size > 1 ? `${k.slice(5, 10)} ${k.slice(11)}` : k.slice(11));
    if (sorted.length < 2) return sorted.map((p) => ({ ...p, label: fmt(p.label) }));
    const startMs = Date.parse(`${sorted[0]!.label}:00Z`), endMs = Date.parse(`${sorted[sorted.length - 1]!.label}:00Z`);
    const hours = Math.round((endMs - startMs) / (60 * 60 * 1000));
    if (Number.isFinite(hours) && hours >= 1 && hours <= 48) {
      const byKey = new Map(sorted.map((p) => [p.label, p]));
      const filled: FinOpsSpendPoint[] = [];
      for (let h = 0; h <= hours; h += 1) {
        const k = `${new Date(startMs + h * 3600_000).toISOString().slice(0, 13)}:00`;
        const hit = byKey.get(k);
        filled.push({ label: fmt(k), spendUsd: hit?.spendUsd ?? 0, tokens: hit?.tokens ?? 0 });
      }
      return filled;
    }
    return sorted.map((p) => ({ ...p, label: fmt(p.label) }));
  }
  if (sorted.length < 2) return sorted;
  if (hourly) {
    const first = /^(\d{2}):00$/.exec(sorted[0]!.label);
    const last = /^(\d{2}):00$/.exec(sorted[sorted.length - 1]!.label);
    if (first && last) {
      const startH = Number(first[1]), endH = Number(last[1]);
      if (startH >= 0 && endH <= 23 && endH > startH) {
        const byLabel = new Map(sorted.map((p) => [p.label, p]));
        const filled: FinOpsSpendPoint[] = [];
        for (let h = startH; h <= endH; h += 1) {
          const lbl = `${String(h).padStart(2, '0')}:00`;
          filled.push(byLabel.get(lbl) ?? { label: lbl, spendUsd: 0, tokens: 0 });
        }
        return filled;
      }
    }
  } else {
    const startMs = Date.parse(`${sorted[0]!.label}T00:00:00Z`);
    const endMs = Date.parse(`${sorted[sorted.length - 1]!.label}T00:00:00Z`);
    const days = Math.round((endMs - startMs) / MS_PER_DAY);
    if (Number.isFinite(days) && days >= 1 && days <= 60) {
      const byLabel = new Map(sorted.map((p) => [p.label, p]));
      const filled: FinOpsSpendPoint[] = [];
      for (let d = 0; d <= days; d += 1) {
        const lbl = new Date(startMs + d * MS_PER_DAY).toISOString().slice(0, 10);
        filled.push(byLabel.get(lbl) ?? { label: lbl, spendUsd: 0, tokens: 0 });
      }
      return filled;
    }
  }
  return sorted;
}

/**
 * Filters usage ledger rows and provenance spans according to the active FinOps timeframe.
 * Returns original arrays untouched when `timeframe` is `undefined` or `'all'`.
 */
export function filterUsageAndSpansByTimeframe(
  usageRows: UsageLedgerRecord[],
  provenanceSpans: ProvenanceSpanRecord[],
  dateDay: string,
  _dateMonth: string,
  timeframe?: FinOpsTimeframe,
  nowIso?: string,
  tzOffsetMinutes = 0,
): ScopedFinOpsInputs {
  if (!timeframe || timeframe === 'all') {
    return { usageRows, provenanceSpans };
  }
  if (timeframe === 'today') {
    const shiftMs = Number.isFinite(tzOffsetMinutes) ? tzOffsetMinutes * 60_000 : 0;
    const dayOf = (iso?: string, fallback?: string) => {
      const ms = iso ? Date.parse(iso) : NaN;
      return Number.isFinite(ms) ? new Date(ms - shiftMs).toISOString().slice(0, 10) : (fallback || '');
    };
    return {
      usageRows: usageRows.filter((row) => dayOf(row.timestamp, row.dateDay) === dateDay),
      provenanceSpans: provenanceSpans.filter((span) => dayOf(span.createdAt) === dateDay),
    };
  }
  const anchorMs = parseAnchorMs(dateDay, timeframe, nowIso);
  if (timeframe === 'live') {
    return {
      usageRows: usageRows.filter((row) => isWithinTrailingMs(row.timestamp, anchorMs, MS_PER_DAY)),
      provenanceSpans: provenanceSpans.filter((span) => isWithinTrailingMs(span.createdAt, anchorMs, MS_PER_DAY)),
    };
  }
  if (timeframe === '7d') {
    const windowMs = 7 * MS_PER_DAY;
    return {
      usageRows: usageRows.filter((row) => isWithinTrailingMs(row.timestamp, anchorMs, windowMs)),
      provenanceSpans: provenanceSpans.filter((span) => isWithinTrailingMs(span.createdAt, anchorMs, windowMs)),
    };
  }
  if (timeframe === '30d') {
    const windowMs = 30 * MS_PER_DAY;
    return {
      usageRows: usageRows.filter((row) => isWithinTrailingMs(row.timestamp, anchorMs, windowMs)),
      provenanceSpans: provenanceSpans.filter((span) => isWithinTrailingMs(span.createdAt, anchorMs, windowMs)),
    };
  }
  return { usageRows, provenanceSpans };
}
