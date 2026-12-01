/**
 * @fileoverview Offline mock `fetch` builders and response fixtures for `@matrix/llm-gateway` tests.
 */

import type { FetchLike } from '../src/index.ts';

/** Recorded mock HTTP call for request payload assertions. */
export interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

/** Creates a JSON `Response` with optional custom HTTP status and headers. */
export function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

/** Creates a mock `FetchLike` router that records calls and delegates by URL/method. */
export function createMockFetch(
  handler: (call: RecordedCall) => Response | Promise<Response>,
): { fetchFn: FetchLike; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchFn: FetchLike = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    const rawHeaders = new Headers(init?.headers);
    const headers: Record<string, string> = {};
    rawHeaders.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    const call: RecordedCall = { url, method, headers, body };
    calls.push(call);
    return handler(call);
  };
  return { fetchFn, calls };
}

/** Sample Gemini `/v1beta/models` fixture. */
export const GEMINI_MODELS_FIXTURE = {
  models: [
    {
      name: 'models/gemini-2.5-pro',
      displayName: 'Gemini 2.5 Pro',
      inputTokenLimit: 1048576,
      outputTokenLimit: 65536,
      supportedGenerationMethods: ['generateContent', 'createCachedContent'],
      thinking: true,
    },
  ],
};

/** Sample Gemini `:generateContent` fixture with thinking, cached tokens, and functionCall. */
export const GEMINI_CHAT_FIXTURE = {
  candidates: [
    {
      content: {
        parts: [
          { text: 'Checking AST first.', thought: true },
          { text: 'I will inspect the file.' },
          { functionCall: { id: 'fc_1', name: 'read_file', args: { path: 'src/index.ts' } } },
        ],
      },
    },
  ],
  usageMetadata: {
    promptTokenCount: 1200,
    candidatesTokenCount: 85,
    cachedContentTokenCount: 900,
    thoughtsTokenCount: 310,
    totalTokenCount: 1595,
  },
};

/** Mock fetch handler covering OpenRouter discovery, endpoints, balance, chat, and generation sync. */
export function createOpenRouterMockFetch(): { fetchFn: FetchLike; calls: RecordedCall[] } {
  return createMockFetch((call) => {
    if (call.url.endsWith('/models/user')) {
      return jsonResponse({
        data: [
          {
            id: 'anthropic/claude-sonnet-4',
            name: 'Claude Sonnet 4',
            context_length: 200000,
            top_provider: { max_completion_tokens: 16384 },
            supported_parameters: ['tools', 'reasoning'],
            architecture: { modality: 'text+image->text' },
            pricing: { prompt: '0.000003', completion: '0.000015', input_cache_read: '0.0000003' },
          },
        ],
      });
    }
    if (call.url.endsWith('/endpoints')) {
      return jsonResponse({
        data: {
          endpoints: [
            { provider_name: 'Anthropic', quantization: 'bf16', context_length: 200000 },
            { provider_name: 'AWS Bedrock', quantization: 'fp8', context_length: 200000 },
          ],
        },
      });
    }
    if (call.url.endsWith('/auth/key')) {
      return jsonResponse({ data: { limit: 50, limit_remaining: 42.5, usage: 7.5, is_free_tier: false } });
    }
    if (call.url.endsWith('/chat/completions')) {
      return jsonResponse({
        id: 'gen-abc123',
        model: 'anthropic/claude-sonnet-4',
        choices: [{ message: { content: 'OK' } }],
      });
    }
    return jsonResponse({
      data: {
        id: 'gen-abc123',
        model: 'anthropic/claude-sonnet-4',
        provider_name: 'AWS Bedrock',
        total_cost: 0.0042,
        cache_discount: 0.0011,
        native_tokens_prompt: 400,
        native_tokens_completion: 60,
        native_tokens_cached: 200,
        native_tokens_reasoning: 25,
      },
    });
  });
}

/** Mock fetch handler covering Ollama and LM Studio local runtime probes. */
export function createLocalRuntimeMockFetch(): { fetchFn: FetchLike; calls: RecordedCall[] } {
  return createMockFetch((call) => {
    if (call.url === 'http://127.0.0.1:11434/api/version') return jsonResponse({ version: '0.6.2' });
    if (call.url === 'http://127.0.0.1:11434/api/tags') {
      return jsonResponse({
        models: [{ name: 'qwen2.5-coder:32b', size: 20_000_000_000, details: { quantization_level: 'Q4_K_M' } }],
      });
    }
    if (call.url === 'http://127.0.0.1:11434/api/show') {
      return jsonResponse({ capabilities: ['tools', 'thinking'], model_info: { 'qwen2.context_length': 32768 } });
    }
    if (call.url === 'http://127.0.0.1:11434/api/ps') {
      return jsonResponse({
        models: [{ model: 'qwen2.5-coder:32b', size: 20_971_520_000, size_vram: 10_485_760_000 }],
      });
    }
    if (call.url === 'http://127.0.0.1:11434/api/chat') {
      return jsonResponse({ model: 'qwen2.5-coder:32b', message: { content: 'ok' } });
    }
    if (call.url === 'http://127.0.0.1:1234/api/v0/models') {
      return jsonResponse({
        data: [{ id: 'deepseek-r1-distill', state: 'loaded', quantization: 'Q4_K_M', max_context_length: 32768 }],
      });
    }
    return jsonResponse({}, 404);
  });
}
