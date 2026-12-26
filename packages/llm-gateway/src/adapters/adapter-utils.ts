/**
 * @fileoverview Shared HTTP, error, header-parsing, OpenAI-format mapping, and
 * prompt-prefix ordering utilities for all Matrix LLM provider adapters.
 */

import type { ProviderId } from '../../../shared-types/src/index.ts';

export {
  buildByteStableMessages,
  buildNormalizedUsage,
  normalizeMistralMessages,
  parseJsonArgs,
  parseToolCallArgs,
  sanitizeMistralToolCallIds,
  subtractIncluded,
  toOpenAIChatMessages,
  toOpenAIToolDefinitions,
} from './adapter-tools.helper.ts';

/** Resolves a plaintext API key from the Matrix security vault by key ID. */
export type SecretResolver = (apiKeyId: string) => Promise<string> | string;

/** Minimal Fetch API signature for injectable offline-testable HTTP transport. */
export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/** Live provider rate-limit metadata extracted from HTTP response headers. */
export interface RateLimitInfo {
  remainingRequests?: number;
  remainingTokens?: number;
  resetAt?: string;
}

/** Structured HTTP error thrown by provider adapters for SmartRouter failover. */
export class GatewayHttpError extends Error {
  readonly statusCode: number;
  readonly retryable: boolean;
  readonly provider?: ProviderId;
  readonly bodyText?: string;

  /** Creates a structured gateway HTTP error. */
  constructor(
    message: string,
    statusCode: number,
    options?: { retryable?: boolean; provider?: ProviderId; bodyText?: string },
  ) {
    super(message);
    this.name = 'GatewayHttpError';
    this.statusCode = statusCode;
    this.retryable =
      options?.retryable ?? (statusCode === 429 || (statusCode >= 500 && statusCode < 600));
    this.provider = options?.provider;
    this.bodyText = options?.bodyText;
  }
}

/** Parses a numeric HTTP header value safely, returning `undefined` when absent or invalid. */
export function parseNumericHeader(headers: Headers, name: string): number | undefined {
  const raw = headers.get(name);
  if (raw === null || raw.trim() === '') return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Validates a non-null API key ID and resolves its secret via `SecretResolver`. */
export async function requireApiKey(
  apiKeyId: string | null,
  resolveSecret: SecretResolver,
  provider: ProviderId,
): Promise<string> {
  if (!apiKeyId) {
    throw new GatewayHttpError(`API key ID is required for provider "${provider}"`, 401, {
      retryable: false,
      provider,
    });
  }
  return await resolveSecret(apiKeyId);
}

/** Returns true if an error represents a transient network, rate-limit (429), or 5xx availability failure. */
export function isRetryableGatewayError(err: unknown): boolean {
  if (err && typeof err === 'object' && 'name' in err && (err as { name?: string }).name === 'AbortError') return false;
  if (err instanceof GatewayHttpError) return err.retryable;
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /\bHTTP\s+(?:429|502|503|504)\b|rate.?limit|too many requests|overloaded|temporarily unavailable|ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang up|network\/timeout/i.test(msg);
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(signal?.reason ?? new Error('AbortError')); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Executes an HTTP request via `fetchFn` with transient 429/5xx/network backoff and parses JSON. */
export async function fetchJson<T>(
  fetchFn: FetchLike,
  url: string,
  init: RequestInit,
  provider: ProviderId,
  timeoutMs = 30_000,
  maxRetries = 2,
): Promise<{ data: T; headers: Headers }> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (init.signal?.aborted) throw init.signal.reason ?? new Error('AbortError');
    const signal = init.signal ?? AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await fetchFn(url, { ...init, signal });
    } catch (err) {
      if (init.signal?.aborted) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      lastErr = new GatewayHttpError(`${provider} network/timeout error: ${msg}`, 504, { retryable: true, provider });
      if (attempt < maxRetries) { await sleepAbortable(400 * (2 ** attempt), init.signal ?? undefined); continue; }
      throw lastErr;
    }
    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      const gwErr = new GatewayHttpError(
        `${provider} HTTP ${response.status}: ${bodyText || response.statusText}`,
        response.status,
        { provider, bodyText },
      );
      if (gwErr.retryable && attempt < maxRetries) {
        const ra = parseNumericHeader(response.headers, 'retry-after');
        const delay = ra && ra > 0 ? Math.min(5_000, ra * 1_000) : 400 * (2 ** attempt);
        await sleepAbortable(delay, init.signal ?? undefined);
        lastErr = gwErr;
        continue;
      }
      throw gwErr;
    }
    try {
      const data = (await response.json()) as T;
      return { data, headers: response.headers };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      lastErr = new GatewayHttpError(`${provider} invalid JSON response: ${msg}`, 502, { retryable: true, provider });
      if (attempt < maxRetries) { await sleepAbortable(400 * (2 ** attempt), init.signal ?? undefined); continue; }
      throw lastErr;
    }
  }
  throw lastErr;
}
