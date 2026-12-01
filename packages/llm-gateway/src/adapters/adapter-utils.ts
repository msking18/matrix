/**
 * @fileoverview Shared HTTP, error, header-parsing, OpenAI-format mapping, and
 * prompt-prefix ordering utilities for all Matrix LLM provider adapters.
 */

import type { ProviderId } from '../../../shared-types/src/index.ts';

export {
  buildByteStableMessages,
  buildNormalizedUsage,
  parseJsonArgs,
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

/** Executes an HTTP request via `fetchFn` and parses JSON, throwing `GatewayHttpError` on failure. */
export async function fetchJson<T>(
  fetchFn: FetchLike,
  url: string,
  init: RequestInit,
  provider: ProviderId,
  timeoutMs = 30_000,
): Promise<{ data: T; headers: Headers }> {
  const signal = init.signal ?? AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await fetchFn(url, { ...init, signal });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new GatewayHttpError(`${provider} network/timeout error: ${msg}`, 504, { retryable: true, provider });
  }
  if (!response.ok) {
    const bodyText = await response.text().catch(() => '');
    throw new GatewayHttpError(
      `${provider} HTTP ${response.status}: ${bodyText || response.statusText}`,
      response.status,
      { provider, bodyText },
    );
  }
  try {
    const data = (await response.json()) as T;
    return { data, headers: response.headers };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new GatewayHttpError(`${provider} invalid JSON response: ${msg}`, 502, { retryable: true, provider });
  }
}
