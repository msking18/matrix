/**
 * @fileoverview Deterministic call fingerprinting and result hashing for retry
 * tracking, oscillation detection, and no-progress checks.
 */
import { createHash } from 'node:crypto';
import type { NormalizedToolCall } from '../../../../../../packages/shared-types/src/index.ts';

function stableSerialize(val: unknown): string {
  if (val === null || val === undefined) return String(val);
  if (typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(stableSerialize).join(',')}]`;
  const rec = val as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableSerialize(rec[k])}`).join(',')}}`;
}

/** Returns a stable fingerprint for `(toolName, normalizedArgs)`. */
export function fingerprintToolCall(call: NormalizedToolCall): string {
  const argsJson = stableSerialize(call.arguments ?? {});
  const digest = createHash('sha1').update(argsJson).digest('hex').slice(0, 12);
  return `${call.name}:${digest}`;
}

/** Returns a compact hash of a tool output string for repetition/oscillation checks. */
export function hashToolResult(output: string): string {
  const normalized = String(output || '').replace(/\s+/g, ' ').trim().slice(0, 2000);
  return createHash('sha1').update(normalized).digest('hex').slice(0, 12);
}
