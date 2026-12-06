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

/** Computes the next UTC Date strictly after `fromDate` matching `cronExpr`. */
export function computeNextCronRun(cronExpr: string, fromDate = new Date()): Date {
  const parsed = parseCronExpr(cronExpr);
  const d = new Date(fromDate.getTime());
  d.setUTCSeconds(0, 0);
  d.setUTCMinutes(d.getUTCMinutes() + 1);

  // Search up to 366 days ahead (527,040 minutes)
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
