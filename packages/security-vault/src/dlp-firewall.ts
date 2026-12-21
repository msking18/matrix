/**
 * @fileoverview Bidirectional Data Loss Prevention (DLP) secret redaction firewall (Layer 5).
 *
 * Security invariants:
 * - Never retains registered plaintext secrets or reversible encodings in memory;
 *   stores only SHA-256 digests and 32-bit rolling hashes per variant length.
 * - Detects raw, Base64, Base64URL, Hex (lower/upper), and URL-encoded secret variants.
 * - Merges overlapping pattern, fingerprint, and Shannon-entropy spans before replacing
 *   with `[REDACTED_MATRIX_SECRET]`.
 */

import { createHash } from 'node:crypto';
import type { DlpRedactionResult } from '../../shared-types/src/index.ts';

/** Canonical placeholder replacing all redacted secret occurrences. */
export const DLP_REDACTION_PLACEHOLDER = '[REDACTED_MATRIX_SECRET]';

const ROLLING_BASE = 131;
const MIN_ENTROPY_LENGTH = 32;
const MIN_SHANNON_ENTROPY = 4.6;

interface FingerprintEntry { keyId: string; length: number; rollingHash: number; fullHash: string; category: string; }
interface MatchSpan { start: number; end: number; category: string; }

const KNOWN_SECRET_PATTERNS: ReadonlyArray<{ category: string; regex: RegExp }> = [
  { category: 'pattern-google-api', regex: /AIza[0-9A-Za-z_-]{35}/g },
  { category: 'pattern-sk-ant', regex: /sk-ant-[A-Za-z0-9_-]{20,}/g },
  { category: 'pattern-sk-proj', regex: /sk-proj-[A-Za-z0-9_-]{20,}/g },
  { category: 'pattern-sk-or', regex: /sk-or-v1-[A-Za-z0-9]{20,}/g },
  { category: 'pattern-groq-key', regex: /gsk_[A-Za-z0-9]{20,}/g },
  { category: 'pattern-xai-key', regex: /xai-[A-Za-z0-9_-]{20,}/g },
  { category: 'pattern-cerebras-key', regex: /csk-[A-Za-z0-9_-]{20,}/g },
  { category: 'pattern-github-pat', regex: /ghp_[A-Za-z0-9]{20,}/g },
  { category: 'pattern-aws-akia', regex: /AKIA[0-9A-Z]{16}/g },
  { category: 'pattern-connection-uri', regex: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^\s'"`@]+:[^\s'"`@]+@[^\s'"`]+/gi },
];

const sha256Hex = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

function rollingHash(text: string, length: number): number {
  let hash = 0;
  for (let i = 0; i < length; i++) hash = (Math.imul(hash, ROLLING_BASE) + text.charCodeAt(i)) >>> 0;
  return hash;
}

function powMod32(base: number, exp: number): number {
  let result = 1;
  for (let factor = base >>> 0, p = exp; p > 0; p >>>= 1) {
    if ((p & 1) === 1) result = Math.imul(result, factor) >>> 0;
    factor = Math.imul(factor, factor) >>> 0;
  }
  return result;
}

function shannonEntropy(token: string): number {
  const counts = new Map<number, number>();
  for (let i = 0; i < token.length; i++) counts.set(token.charCodeAt(i), (counts.get(token.charCodeAt(i)) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / token.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/**
 * Bidirectional DLP scanner that scrubs registered secrets (across multiple encodings),
 * well-known provider token formats, and high-entropy credentials from text payloads.
 */
export class DlpSecretFirewall {
  private readonly entriesByKey = new Map<string, FingerprintEntry[]>();
  private readonly indexByLength = new Map<number, Map<number, FingerprintEntry[]>>();

  /**
   * Registers non-reversible SHA-256 fingerprints for raw, Base64, Base64URL, Hex, and
   * URL-encoded variants of a vault secret without retaining plaintext.
   */
  registerSecret(keyId: string, plaintextSecret: string): void {
    this.unregisterSecret(keyId);
    if (plaintextSecret.length === 0) return;

    const rawBuf = Buffer.from(plaintextSecret, 'utf8');
    let candidates: Array<[string, string]>;
    try {
      const hexLower = rawBuf.toString('hex');
      candidates = [
        ['registered-key-raw', plaintextSecret],
        ['registered-key-base64', rawBuf.toString('base64')],
        ['registered-key-base64url', rawBuf.toString('base64url')],
        ['registered-key-hex', hexLower],
        ['registered-key-hex', hexLower.toUpperCase()],
        ['registered-key-url', encodeURIComponent(plaintextSecret)],
      ];
    } finally {
      rawBuf.fill(0);
    }

    const seen = new Set<string>();
    const created: FingerprintEntry[] = [];
    for (const [category, value] of candidates) {
      if (value.length === 0 || seen.has(value)) continue;
      seen.add(value);
      const entry: FingerprintEntry = {
        keyId,
        length: value.length,
        rollingHash: rollingHash(value, value.length),
        fullHash: sha256Hex(value),
        category,
      };
      created.push(entry);
      const byHash = this.indexByLength.get(entry.length) ?? new Map<number, FingerprintEntry[]>();
      this.indexByLength.set(entry.length, byHash);
      const bucket = byHash.get(entry.rollingHash) ?? [];
      bucket.push(entry);
      byHash.set(entry.rollingHash, bucket);
    }
    this.entriesByKey.set(keyId, created);
  }

  /** Removes all secret fingerprints associated with `keyId`. */
  unregisterSecret(keyId: string): void {
    const existing = this.entriesByKey.get(keyId);
    if (!existing) return;
    for (const entry of existing) {
      const byHash = this.indexByLength.get(entry.length);
      const bucket = byHash?.get(entry.rollingHash);
      if (!byHash || !bucket) continue;
      const filtered = bucket.filter((item) => item.keyId !== keyId);
      if (filtered.length > 0) byHash.set(entry.rollingHash, filtered);
      else byHash.delete(entry.rollingHash);
      if (byHash.size === 0) this.indexByLength.delete(entry.length);
    }
    this.entriesByKey.delete(keyId);
  }

  /**
   * Scans `input` for registered secrets, provider key patterns, and high-entropy tokens,
   * returning sanitized text alongside redaction telemetry.
   */
  scrub(input: string): DlpRedactionResult {
    if (input.length === 0) return { sanitizedText: input, redactedCount: 0, matchedCategories: [] };
    const spans = [...this.scanFingerprints(input), ...this.scanRegexAndEntropy(input)];
    if (spans.length === 0) return { sanitizedText: input, redactedCount: 0, matchedCategories: [] };

    spans.sort((a, b) => a.start - b.start || b.end - a.end);
    const merged: MatchSpan[] = [];
    const categories = new Set<string>();
    for (const span of spans) {
      categories.add(span.category);
      const prev = merged[merged.length - 1];
      if (prev && span.start <= prev.end) prev.end = Math.max(prev.end, span.end);
      else merged.push({ ...span });
    }

    let cursor = 0;
    let sanitizedText = '';
    for (const span of merged) {
      sanitizedText += input.slice(cursor, span.start) + DLP_REDACTION_PLACEHOLDER;
      cursor = span.end;
    }
    return { sanitizedText: sanitizedText + input.slice(cursor), redactedCount: merged.length, matchedCategories: [...categories] };
  }

  private scanFingerprints(input: string): MatchSpan[] {
    const spans: MatchSpan[] = [];
    for (const [len, byHash] of this.indexByLength.entries()) {
      if (input.length < len) continue;
      const powB = powMod32(ROLLING_BASE, len - 1);
      let hash = rollingHash(input, len);
      for (let i = 0; i <= input.length - len; i++) {
        const bucket = byHash.get(hash);
        const digest = bucket ? sha256Hex(input.slice(i, i + len)) : '';
        const match = bucket?.find((item) => item.fullHash === digest);
        if (match) spans.push({ start: i, end: i + len, category: match.category });
        if (i < input.length - len) {
          const leading = Math.imul(input.charCodeAt(i), powB) >>> 0;
          hash = (Math.imul((hash - leading) >>> 0, ROLLING_BASE) + input.charCodeAt(i + len)) >>> 0;
        }
      }
    }
    return spans;
  }

  private scanRegexAndEntropy(input: string): MatchSpan[] {
    const spans: MatchSpan[] = [];
    for (const { category, regex } of KNOWN_SECRET_PATTERNS) {
      regex.lastIndex = 0;
      for (let m = regex.exec(input); m !== null; m = regex.exec(input)) spans.push({ start: m.index, end: m.index + m[0].length, category });
    }
    const tokenRegex = new RegExp(`[A-Za-z0-9+/=_-]{${MIN_ENTROPY_LENGTH},}`, 'g');
    for (let m = tokenRegex.exec(input); m !== null; m = tokenRegex.exec(input)) {
      const token = m[0];
      if (/[a-z]/.test(token) && /[A-Z]/.test(token) && /\d/.test(token) && shannonEntropy(token) >= MIN_SHANNON_ENTROPY) {
        // Avoid false positives on public http(s) URL path segments (e.g. Google News topic IDs).
        // Query strings (?token=...), known secret prefixes, and registered Vault fingerprints still scrub.
        const segStart = Math.max(
          input.lastIndexOf(' ', m.index),
          input.lastIndexOf('\n', m.index),
          input.lastIndexOf('"', m.index),
          input.lastIndexOf("'", m.index),
          input.lastIndexOf('(', m.index),
        ) + 1;
        const prefix = input.slice(segStart, m.index);
        if (/^https?:\/\/[^?\s"']+$/i.test(prefix)) continue;
        spans.push({ start: m.index, end: m.index + token.length, category: 'high-entropy-token' });
      }
    }
    return spans;
  }
}
