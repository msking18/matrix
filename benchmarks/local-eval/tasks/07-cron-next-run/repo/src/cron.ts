/**
 * Computes the next UTC Date strictly after `after` matching 5-field cron `expr`.
 */
export function nextRun(expr: string, after: Date): Date {
  // BUG: stub always adds 1 minute regardless of cron expression
  void expr;
  const d = new Date(after.getTime());
  d.setUTCSeconds(0, 0);
  d.setUTCMinutes(d.getUTCMinutes() + 1);
  return d;
}
