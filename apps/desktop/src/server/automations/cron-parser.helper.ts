/**
 * @fileoverview Zero-dependency 5-field Cron expression validator and next-run calculator.
 * Format: `minute hour dayOfMonth month dayOfWeek` (supports `*`, step `/n`, `a-b`, `a,b`, `n`).
 */

function parseCronField(field: string, min: number, max: number): Set<number> {
  const out = new Set<number>();
  for (const part of field.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) throw new Error(`Empty cron field part in "${field}"`);
    const [rangePart, stepStr] = trimmed.split('/');
    const step = stepStr !== undefined ? Number(stepStr) : 1;
    if (!Number.isInteger(step) || step < 1) throw new Error(`Invalid cron step "${trimmed}"`);

    let start = min;
    let end = max;
    if (rangePart !== '*') {
      if (rangePart.includes('-')) {
        const [a, b] = rangePart.split('-').map(Number);
        if (!Number.isInteger(a) || !Number.isInteger(b) || a < min || b > max || a > b) {
          throw new Error(`Invalid cron range "${trimmed}"`);
        }
        start = a;
        end = b;
      } else {
        const n = Number(rangePart);
        if (!Number.isInteger(n) || n < min || n > max) throw new Error(`Invalid cron value "${trimmed}"`);
        start = n;
        end = stepStr !== undefined ? max : n;
      }
    }
    for (let v = start; v <= end; v += step) out.add(v);
  }
  return out;
}

/** Validates a 5-field cron expression, returning parsed field sets. */
export function parseCronExpr(cronExpr: string) {
  const parts = cronExpr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`Cron expression must have 5 fields, got "${cronExpr}"`);
  return {
    minutes: parseCronField(parts[0]!, 0, 59),
    hours: parseCronField(parts[1]!, 0, 23),
    days: parseCronField(parts[2]!, 1, 31),
    months: parseCronField(parts[3]!, 1, 12),
    weekdays: parseCronField(parts[4]!, 0, 6),
  };
}

/** Returns `true` if `cronExpr` is a valid 5-field cron expression. */
export function validateCronExpr(cronExpr: string): boolean {
  try { parseCronExpr(cronExpr); return true; } catch { return false; }
}

const WEEKDAY_MAP: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const FMT_CACHE = new Map<string, Intl.DateTimeFormat>();

/** Returns the host OS IANA timezone name, falling back to `'UTC'`. */
export function getLocalTimeZone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
}

/** Validates whether `tz` is a recognized IANA timezone identifier. */
export function isValidTimeZone(tz: string): boolean {
  const trimmed = tz.trim();
  if (!trimmed) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: trimmed }); return true; } catch { return false; }
}

function getZoneFormatter(tz: string): Intl.DateTimeFormat {
  let fmt = FMT_CACHE.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      weekday: 'short',
      hour: 'numeric',
      minute: 'numeric',
    });
    FMT_CACHE.set(tz, fmt);
  }
  return fmt;
}

function getZoneParts(d: Date, fmt: Intl.DateTimeFormat) {
  let month = 0, day = 0, weekday = 0, hour = 0, minute = 0;
  for (const part of fmt.formatToParts(d)) {
    if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'weekday') weekday = WEEKDAY_MAP[part.value] ?? 0;
    else if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'minute') minute = Number(part.value);
  }
  return { month, day, weekday, hour, minute };
}

/** Computes the next Date strictly after `fromDate` matching `cronExpr` (UTC unless a non-UTC IANA `timezone` is supplied). */
export function computeNextCronRun(cronExpr: string, fromDate = new Date(), timezone?: string): Date {
  const parsed = parseCronExpr(cronExpr);
  const d = new Date(fromDate.getTime());
  d.setUTCSeconds(0, 0);
  d.setUTCMinutes(d.getUTCMinutes() + 1);

  const tz = timezone?.trim();
  if (!tz || tz === 'UTC' || tz === 'Etc/UTC') {
    for (let i = 0; i < 527_040; i++) {
      if (
        parsed.minutes.has(d.getUTCMinutes())
        && parsed.hours.has(d.getUTCHours())
        && parsed.days.has(d.getUTCDate())
        && parsed.months.has(d.getUTCMonth() + 1)
        && parsed.weekdays.has(d.getUTCDay())
      ) {
        return d;
      }
      d.setUTCMinutes(d.getUTCMinutes() + 1);
    }
    throw new Error(`No matching cron timestamp found within 1 year for "${cronExpr}"`);
  }

  if (!isValidTimeZone(tz)) {
    throw new Error(`Invalid IANA timezone "${tz}" for cron expression "${cronExpr}"`);
  }
  const fmt = getZoneFormatter(tz);
  const maxMs = d.getTime() + 366 * 86_400_000;
  while (d.getTime() <= maxMs) {
    const p = getZoneParts(d, fmt);
    if (
      parsed.minutes.has(p.minute)
      && parsed.hours.has(p.hour)
      && parsed.days.has(p.day)
      && parsed.months.has(p.month)
      && parsed.weekdays.has(p.weekday)
    ) {
      return new Date(d.getTime());
    }
    const advanceMin = (!parsed.months.has(p.month) || !parsed.days.has(p.day) || !parsed.weekdays.has(p.weekday) || !parsed.hours.has(p.hour))
      ? Math.max(1, 60 - p.minute)
      : 1;
    d.setUTCMinutes(d.getUTCMinutes() + advanceMin);
  }
  throw new Error(`No matching cron timestamp found within 1 year for "${cronExpr}" (${tz})`);
}
