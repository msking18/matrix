/**
 * @fileoverview Local Gateway Passthrough Proxy (`127.0.0.1:11435`) implementing
 * Matrix F-14 and ADR D7 / D10 Layers 2 & 5 for external terminal CLI agents.
 *
 * Security invariants:
 * - External CLIs only ever receive short-lived, PID-bound `mtx_ephem_*` tokens.
 * - Every request is validated against loopback `Host` rules and stripped of browser
 *   CORS/CSRF headers (`Origin`, `Referer`, `Sec-Fetch-*`) via `EphemeralTokenManager`.
 * - Every incoming message text is scrubbed by `DlpSecretFirewall` before dispatch.
 */

import type {
  EphemeralTokenGrant,
  LLMChatRequest,
  LLMChatResponse,
  NormalizedTokenUsage,
  ProviderId,
} from '../../../shared-types/src/index.ts';
import type { DlpSecretFirewall, EphemeralTokenManager } from '../../../security-vault/src/index.ts';
import { GatewayHttpError } from '../adapters/adapter-utils.ts';
import {
  formatAnthropicMessageResponse,
  formatOpenAIChatResponse,
  parseAnthropicMessageRequest,
  parseOpenAIChatRequest,
} from './proxy-mappers.ts';

/** Normalized HTTP request passed into `LocalGatewayProxy.handleRequest`. */
export interface ProxyHttpRequest {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
}

/** Normalized HTTP response returned by `LocalGatewayProxy.handleRequest`. */
export interface ProxyHttpResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: unknown;
}

/** Telemetry event emitted after a successful CLI passthrough LLM turn. */
export interface PassthroughUsageEvent {
  grant: EphemeralTokenGrant;
  provider: ProviderId;
  modelId: string;
  usage: NormalizedTokenUsage;
}

/** Dependencies and callbacks required to instantiate `LocalGatewayProxy`. */
export interface LocalGatewayProxyOptions {
  tokenManager: EphemeralTokenManager;
  dlpFirewall: DlpSecretFirewall;
  executeTurn: (params: {
    grant: EphemeralTokenGrant;
    request: LLMChatRequest;
  }) => Promise<{ response: LLMChatResponse; provider: ProviderId }>;
  onPassthroughUsage?: (event: PassthroughUsageEvent) => void | Promise<void>;
}

const JSON_HEADERS: Record<string, string> = { 'content-type': 'application/json' };
const DEFAULT_PROXY_PORT = 11435;

function jsonResponse(statusCode: number, body: unknown): ProxyHttpResponse {
  return { statusCode, headers: { ...JSON_HEADERS }, body };
}

function readHeader(
  headers: Record<string, string | string[] | undefined>,
  targetName: string,
): string | undefined {
  const lower = targetName.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== lower || value === undefined) continue;
    return Array.isArray(value) ? value[0] : value;
  }
  return undefined;
}

function extractPassthroughToken(headers: Record<string, string | string[] | undefined>): string {
  const authHeader = readHeader(headers, 'authorization');
  if (authHeader) {
    const match = /^bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match?.[1]) return match[1].trim();
  }
  const apiKeyHeader = readHeader(headers, 'x-api-key');
  return apiKeyHeader ? apiKeyHeader.trim() : '';
}

function parseBodyRecord(body: unknown): Record<string, unknown> | null {
  let candidate = body;
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate) as unknown;
    } catch {
      return null;
    }
  }
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) return null;
  return candidate as Record<string, unknown>;
}

/**
 * Builds sanitized environment variables injected into spawned terminal processes
 * so OpenAI- and Anthropic-compatible CLIs route through the local Matrix proxy
 * using a short-lived `mtx_ephem_*` token instead of real vault secrets.
 */
export function buildTerminalProxyEnv(params: {
  port?: number;
  ephemeralToken: string;
  conversationNodeId: string;
}): Record<string, string> {
  const port = params.port ?? DEFAULT_PROXY_PORT;
  return {
    OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
    OPENAI_API_KEY: params.ephemeralToken,
    ANTHROPIC_API_KEY: params.ephemeralToken,
    MATRIX_SESSION_NODE_ID: params.conversationNodeId,
  };
}

/**
 * Local loopback passthrough proxy (`127.0.0.1:11435`) handling OpenAI
 * (`/v1/chat/completions`) and Anthropic (`/v1/messages`) requests from external CLIs.
 */
export class LocalGatewayProxy {
  private readonly tokenManager: EphemeralTokenManager;
  private readonly dlpFirewall: DlpSecretFirewall;
  private readonly executeTurn: LocalGatewayProxyOptions['executeTurn'];
  private readonly onPassthroughUsage?: LocalGatewayProxyOptions['onPassthroughUsage'];

  /** Creates a new `LocalGatewayProxy` instance. */
  constructor(options: LocalGatewayProxyOptions) {
    this.tokenManager = options.tokenManager;
    this.dlpFirewall = options.dlpFirewall;
    this.executeTurn = options.executeTurn;
    this.onPassthroughUsage = options.onPassthroughUsage;
  }

  /**
   * Validates loopback/ephemeral-token security invariants, scrubs incoming payloads
   * via DLP, delegates to `executeTurn`, emits metering telemetry, and returns the
   * OpenAI- or Anthropic-formatted JSON response.
   */
  async handleRequest(req: ProxyHttpRequest): Promise<ProxyHttpResponse> {
    const token = extractPassthroughToken(req.headers);
    let grant: EphemeralTokenGrant;
    try {
      grant = this.tokenManager.validateLoopbackRequest(req.headers, token);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return jsonResponse(403, { error: { message } });
    }

    const method = req.method.toUpperCase();
    const cleanPath = req.path.split('?')[0];
    const isOpenAI = cleanPath === '/v1/chat/completions';
    const isAnthropic = cleanPath === '/v1/messages';
    if (method !== 'POST' || (!isOpenAI && !isAnthropic)) {
      return jsonResponse(404, { error: { message: `Unsupported route: ${req.method} ${req.path}` } });
    }

    const payload = parseBodyRecord(req.body);
    if (!payload) {
      return jsonResponse(400, { error: { message: 'Request body must be a JSON object' } });
    }

    const request = isOpenAI
      ? parseOpenAIChatRequest(payload, this.dlpFirewall)
      : parseAnthropicMessageRequest(payload, this.dlpFirewall);

    let turnResult: { response: LLMChatResponse; provider: ProviderId };
    try {
      turnResult = await this.executeTurn({ grant, request });
    } catch (err) {
      const status = err instanceof GatewayHttpError ? err.statusCode : 502;
      const message = err instanceof Error ? err.message : String(err);
      return jsonResponse(status, { error: { message } });
    }
    const { response, provider } = turnResult;
    try {
      await this.onPassthroughUsage?.({
        grant, provider, modelId: response.usage.resolvedModelId, usage: response.usage,
      });
    } catch { /* non-fatal metering failure */ }
    const scrubbedResponse: LLMChatResponse = {
      ...response,
      content: this.dlpFirewall.scrub(response.content).sanitizedText,
      ...(response.reasoningContent !== undefined
        ? { reasoningContent: this.dlpFirewall.scrub(response.reasoningContent).sanitizedText }
        : {}),
    };
    const formatted = isOpenAI
      ? formatOpenAIChatResponse(scrubbedResponse)
      : formatAnthropicMessageResponse(scrubbedResponse);
    return jsonResponse(200, formatted);
  }
}
