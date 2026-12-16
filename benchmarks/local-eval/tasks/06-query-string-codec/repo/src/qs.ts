export type QueryValue = string | string[] | Record<string, string>;

export function parseQuery(raw: string): Record<string, QueryValue> {
  const out: Record<string, QueryValue> = {};
  if (!raw) return out;
  // BUG: does not strip '?', decode '+' as space, handle repeated keys, or bracket objects
  for (const part of raw.split('&')) {
    const [k, v = ''] = part.split('=');
    if (k) out[decodeURIComponent(k)] = decodeURIComponent(v);
  }
  return out;
}

export function stringifyQuery(obj: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    parts.push(`${k}=${String(v)}`);
  }
  return parts.join('&');
}
