/**
 * @fileoverview DLP secret regex patterns, Shannon entropy helper, benign-token
 * false-positive filters, and context-triggered generic credential scanning.
 */

export interface MatchSpan {
  start: number;
  end: number;
  category: string;
}

export const KNOWN_SECRET_PATTERNS: ReadonlyArray<{ category: string; regex: RegExp }> = [
  { category: 'pattern-google-api', regex: /AIza[0-9A-Za-z_-]{35}/g },
  { category: 'pattern-sk-ant', regex: /sk-ant-[A-Za-z0-9_-]{20,}/g },
  { category: 'pattern-sk-proj', regex: /sk-proj-[A-Za-z0-9_-]{20,}/g },
  { category: 'pattern-sk-or', regex: /sk-or-v1-[A-Za-z0-9]{20,}/g },
  { category: 'pattern-groq-key', regex: /gsk_[A-Za-z0-9]{20,}/g },
  { category: 'pattern-xai-key', regex: /xai-[A-Za-z0-9_-]{20,}/g },
  { category: 'pattern-cerebras-key', regex: /csk-[A-Za-z0-9_-]{20,}/g },
  { category: 'pattern-github-pat', regex: /ghp_[A-Za-z0-9]{20,}/g },
  { category: 'pattern-github-token', regex: /\b(?:gh[ousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,})\b/g },
  { category: 'pattern-stripe-live', regex: /\b(?:sk|rk)_live_[A-Za-z0-9]{20,}\b/g },
  { category: 'pattern-slack-token', regex: /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/g },
  { category: 'pattern-jwt', regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { category: 'pattern-dev-token', regex: /\b(?:hf_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,}|glpat-[A-Za-z0-9_-]{20,}|sbp_[A-Za-z0-9]{20,}|pplx-[A-Za-z0-9]{20,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{20,})\b/g },
  { category: 'pattern-pem-private-key', regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g },
  { category: 'pattern-aws-akia', regex: /AKIA[0-9A-Z]{16}/g },
  { category: 'pattern-connection-uri', regex: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^\s'"`@]+:[^\s'"`@]+@[^\s'"`]+/gi },
];

const SECRET_CONTEXT_RE = /(?:(?:secret|token|apikey|api_key|api-key|passwd|password|auth|bearer|credential|private_key|access_key|client_secret|session_id|tok)\s*[:=]|\bbearer\s+)$/i;
const DATA_URI_PREFIX_RE = /^data:[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;[^,\s"']+)*;base64,$/i;
const HTTP_URL_PATH_PREFIX_RE = /^https?:\/\/[^?\s"']+$/i;
const SRI_TOKEN_PREFIX_RE = /^(?:sha256|sha384|sha512|sha1|md5|blake2b)-/i;
const SRI_BEFORE_RE = /(?:sha(?:256|384|512)-|integrity=["']|"integrity"\s*:\s*")$/i;
const FILE_PATH_PREFIX_RE = /^(?:file:\/\/|[A-Za-z]:\\|\/(?:Users|home|var|tmp|opt|usr|etc|mnt|Volumes)\/)/i;
const ASSET_EXT_AFTER_RE = /^\.(?:js|mjs|cjs|ts|tsx|jsx|css|scss|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|eot|wasm|map|json)\b/i;
const STRUCTURED_ATTR_BEFORE_RE = /(?:"(?:imageDataUrl|lastFrameDataUrl|integrity|src|href|d)"\s*:\s*"|\b(?:integrity|src|href|d)=["'])$/i;
const STANDARD_HEX_LENGTHS = new Set([32, 40, 64, 96, 128]);

const AUTH_HEADER_RE = /\b(?:authorization\s*:\s*(?:bearer|token|basic)\s+|x-api-key\s*:\s*)(['"]?)([A-Za-z0-9+/=._-]{16,})\1/gi;
const KV_SECRET_RE = /(?:\b[A-Za-z0-9_.-]*(?:api[_-]?key|secret[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|auth[_-]?token|access[_-]?token|refresh[_-]?token|bearer[_-]?token|session[_-]?token|webhook[_-]?secret|signing[_-]?secret|password|passwd|secret|token))\s*["']?\s*(?::|=)\s*(['"]?)([A-Za-z0-9+/=._-]{16,})\1/gi;
const PLACEHOLDER_VALUE_RE = /^(?:your[_-]?|example[_-]?|dummy[_-]?|test[_-]?|fake[_-]?|sample[_-]?|placeholder|changeme|replace[_-]?me|insert[_-]?|xxxx+|0000+|12345678|abcdefgh)/i;

/** Computes Shannon entropy (bits per character) of `token`. */
export function shannonEntropy(token: string): number {
  const counts = new Map<number, number>();
  for (let i = 0; i < token.length; i++) counts.set(token.charCodeAt(i), (counts.get(token.charCodeAt(i)) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / token.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/** Returns `true` when a high-entropy token appears in a benign non-secret context. */
export function isBenignHighEntropyToken(input: string, start: number, token: string): boolean {
  const segStart = Math.max(
    input.lastIndexOf(' ', start),
    input.lastIndexOf('\n', start),
    input.lastIndexOf('"', start),
    input.lastIndexOf("'", start),
    input.lastIndexOf('(', start),
  ) + 1;
  const segPrefix = input.slice(segStart, start);
  const commaIdx = segPrefix.lastIndexOf(',');
  const dataPrefix = commaIdx >= 0 ? segPrefix.slice(0, commaIdx + 1) : segPrefix;
  if (DATA_URI_PREFIX_RE.test(dataPrefix) || DATA_URI_PREFIX_RE.test(segPrefix)) return true;
  if (HTTP_URL_PATH_PREFIX_RE.test(segPrefix)) return true;
  if (SRI_TOKEN_PREFIX_RE.test(token)) return true;
  const prev32 = input.slice(Math.max(0, start - 32), start);
  if (SRI_BEFORE_RE.test(prev32)) return true;
  if (STANDARD_HEX_LENGTHS.has(token.length) && /^[0-9a-fA-F]+$/.test(token)) return true;
  if (FILE_PATH_PREFIX_RE.test(segPrefix)) return true;
  const after = input.slice(start + token.length, start + token.length + 8);
  if (ASSET_EXT_AFTER_RE.test(after)) return true;
  const prev48 = input.slice(Math.max(0, start - 48), start);
  const hasSecretCtx = SECRET_CONTEXT_RE.test(prev48);
  if (!hasSecretCtx && !/[+/=]/.test(token) && (token.match(/\d/g)?.length ?? 0) < 3) return true;
  if (!hasSecretCtx && token.length > 256) return true;
  if (STRUCTURED_ATTR_BEFORE_RE.test(prev32)) return true;
  return false;
}

/**
 * Scans auth headers and credential-named key/value assignments (`env`, JSON, YAML, query strings),
 * redacting only the secret value while preserving the key/header label.
 */
export function scanContextSecrets(input: string): MatchSpan[] {
  const spans: MatchSpan[] = [];
  for (const regex of [AUTH_HEADER_RE, KV_SECRET_RE]) {
    regex.lastIndex = 0;
    for (let m = regex.exec(input); m !== null; m = regex.exec(input)) {
      const quote = m[1] ?? '';
      const val = m[2] ?? '';
      if (!val || /^[$<%/\.]/.test(val) || val.includes('://')) continue;
      if (PLACEHOLDER_VALUE_RE.test(val)) continue;
      const hasMixedOrDigit = /\d/.test(val) || (/[a-z]/.test(val) && /[A-Z]/.test(val));
      if (!hasMixedOrDigit || shannonEntropy(val) < 3.5) continue;
      const valEnd = m.index + m[0].length - quote.length;
      const valStart = valEnd - val.length;
      spans.push({ start: valStart, end: valEnd, category: 'context-secret' });
    }
  }
  return spans;
}
