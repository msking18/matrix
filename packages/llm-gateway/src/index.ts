/**
 * @fileoverview Barrel exports for `@matrix/llm-gateway` provider adapters,
 * unified local runtime adapter, SmartRouter, and shared HTTP utilities.
 */

export {
  GatewayHttpError,
  buildByteStableMessages,
  buildNormalizedUsage,
  fetchJson,
  normalizeMistralMessages,
  parseJsonArgs,
  parseNumericHeader,
  requireApiKey,
  toOpenAIChatMessages,
  toOpenAIToolDefinitions,
  type FetchLike,
  type RateLimitInfo,
  type SecretResolver,
} from './adapters/adapter-utils.ts';

export { GeminiAdapter, type GeminiAdapterOptions } from './adapters/gemini.adapter.ts';
export { AnthropicAdapter, type AnthropicAdapterOptions } from './adapters/anthropic.adapter.ts';
export { OpenAIAdapter, type OpenAIAdapterOptions } from './adapters/openai.adapter.ts';
export {
  OpenRouterAdapter,
  type OpenRouterAdapterOptions,
  type OpenRouterEndpointInfo,
  type OpenRouterKeyBalance,
} from './adapters/openrouter.adapter.ts';
export {
  CLOUD_OPENAI_COMPAT_PRESETS,
  GroqAdapter,
  OpenAICompatAdapter,
  isOpenAICompatProvider,
  type OpenAICompatAdapterOptions,
  type OpenAICompatPreset,
  type OpenAICompatProviderId,
} from './adapters/openai-compat.adapter.ts';
export {
  UnifiedLocalAdapter,
  type LocalRuntimeId,
  type UnifiedLocalAdapterOptions,
} from './adapters/local-runtime.adapter.ts';
export {
  SmartRouter,
  type DlpScrubber,
  type FailoverEvent,
  type QuotaChecker,
  type RouteTarget,
  type SmartRouterOptions,
  type SmartRouterResult,
} from './smart-router.ts';

export {
  LocalGatewayProxy,
  buildTerminalProxyEnv,
  type LocalGatewayProxyOptions,
  type PassthroughUsageEvent,
  type ProxyHttpRequest,
  type ProxyHttpResponse,
} from './local-proxy/proxy-server.ts';

export {
  formatApiError,
  isAuthGatewayError,
  type FormatApiErrorContext,
  type FormattedApiError,
} from './adapters/error-formatter.ts';
