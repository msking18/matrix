/**
 * @fileoverview Daemon-hosted Metered LLM Proxy (`/proxy/...`) authenticating external
 * OpenAI/Anthropic SDK clients via `proxy:invoke` scoped tokens with DLP & FinOps metering.
 */
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthPrincipal, LLMChatRequest, LLMChatResponse, ProviderId } from '../../../../../packages/shared-types/src/index.ts';
import {
  AnthropicAdapter, GeminiAdapter, OpenAIAdapter, OpenAICompatAdapter, OpenRouterAdapter,
  UnifiedLocalAdapter, isOpenAICompatProvider,
} from '../../../../../packages/llm-gateway/src/index.ts';
import {
  formatAnthropicMessageResponse, formatOpenAIChatResponse,
  parseAnthropicMessageRequest, parseOpenAIChatRequest,
} from '../../../../../packages/llm-gateway/src/local-proxy/proxy-mappers.ts';
import { readJsonBody, sendJson } from '../http/http-utils.helper.ts';
import type { BootstrappedControlPlane } from '../workspace/workspace-bootstrap.ts';
import { requireScope } from './api-auth.helper.ts';

export type ProxyTurnExecutor = (params: {
  request: LLMChatRequest;
  workspaceId: string | null;
  principal: AuthPrincipal;
}) => Promise<{ response: LLMChatResponse; provider: ProviderId; apiKeyId?: string | null }>;

const LOCAL_PROVS = new Set<ProviderId>(['ollama', 'lm-studio', 'llama-cpp', 'vllm']);

/** Infers the target Matrix provider for a proxy model ID, routing `vendor/model` IDs to OpenRouter first. */
export function inferProxyProvider(modelId: string, fallback: ProviderId): ProviderId {
  const m = modelId.toLowerCase();
  if (m.includes('/')) return 'openrouter';
  if (m.includes('claude')) return 'anthropic';
  if (m.includes('gemini')) return 'gemini';
  if (/^(gpt|o1|o3|o4|chatgpt)/.test(m)) return 'openai';
  if (m.includes('deepseek')) return 'deepseek';
  if (m.includes('grok')) return 'xai';
  if (/(mistral|codestral|pixtral)/.test(m)) return 'mistral';
  return fallback;
}

async function defaultExecuteTurn(plane: BootstrappedControlPlane, request: LLMChatRequest): Promise<{ response: LLMChatResponse; provider: ProviderId; apiKeyId: string | null }> {
  const keys = plane.globalRegistry.vault.keysRepo.listKeys().filter((k) => k.status === 'ACTIVE');
  const provider = inferProxyProvider(request.modelId, keys[0]?.provider ?? 'openai');
  if (LOCAL_PROVS.has(provider)) {
    return { provider, apiKeyId: null, response: await new UnifiedLocalAdapter({ runtime: provider }).chat(request, null) };
  }
  const key = keys.find((k) => k.provider === provider) ?? keys[0];
  if (!key) throw new Error(`No active vault API key available for provider "${provider}".`);
  const response = await plane.globalRegistry.vault.enclave.withEphemeralSecret(key.encryptedKey, async (buf) => {
    const resolveSecret = async () => buf.toString('utf8');
    const adapter = key.provider === 'gemini' ? new GeminiAdapter({ resolveSecret })
      : key.provider === 'anthropic' ? new AnthropicAdapter({ resolveSecret })
      : key.provider === 'openai' ? new OpenAIAdapter({ resolveSecret })
      : key.provider === 'openrouter' ? new OpenRouterAdapter({ resolveSecret })
      : isOpenAICompatProvider(key.provider) ? new OpenAICompatAdapter({ provider: key.provider, resolveSecret })
      : new UnifiedLocalAdapter({ runtime: key.provider });
    return adapter.chat(request, key.id);
  });
  return { provider: key.provider, apiKeyId: key.id, response };
}

/** Handles `/proxy/v1/*` and `/proxy/:wsId/v1/*` OpenAI/Anthropic metered proxy requests. */
export async function handleDaemonProxyRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  plane: BootstrappedControlPlane,
  principal: AuthPrincipal | null,
  opts: { enableDaemonProxy?: boolean; executeProxyTurn?: ProxyTurnExecutor } = {},
): Promise<boolean> {
  if (!url.pathname.startsWith('/proxy/')) return false;
  if (!principal) { sendJson(res, 401, { error: { message: 'Unauthorized' } }); return true; }

  const enabled = opts.enableDaemonProxy ?? plane.globalRegistry.settings.getGlobalSettings().daemonProxyEnabled;
  if (!enabled) {
    sendJson(res, 403, { error: { message: 'Daemon LLM Proxy is disabled in Matrix Settings' } });
    return true;
  }

  let pathWsId: string | undefined;
  let subPath = url.pathname.slice('/proxy'.length);
  const wsMatch = subPath.match(/^\/([^/]+)(\/v1\/(?:chat\/completions|messages))$/);
  if (wsMatch && wsMatch[1] !== 'v1') {
    try { pathWsId = decodeURIComponent(wsMatch[1]); } catch { sendJson(res, 400, { error: { message: 'Malformed workspaceId in proxy URL' } }); return true; }
    subPath = wsMatch[2];
  }
  const isOpenAI = subPath === '/v1/chat/completions';
  const isAnthropic = subPath === '/v1/messages';
  if ((req.method ?? 'GET').toUpperCase() !== 'POST' || (!isOpenAI && !isAnthropic)) {
    sendJson(res, 404, { error: { message: `Unsupported proxy route: ${req.method} ${url.pathname}` } });
    return true;
  }

  const hdrWsId = typeof req.headers['x-matrix-workspace-id'] === 'string' ? req.headers['x-matrix-workspace-id'].trim() : '';
  const wsId = pathWsId || hdrWsId || undefined;
  if (!requireScope(res, principal, 'proxy:invoke', wsId)) return true;

  try {
    const payload = (await readJsonBody(req)) as Record<string, unknown>;
    const dlp = plane.globalRegistry.vault.dlpFirewall;
    const request = isOpenAI ? parseOpenAIChatRequest(payload, dlp) : parseAnthropicMessageRequest(payload, dlp);
    const { response, provider, apiKeyId = null } = opts.executeProxyTurn
      ? await opts.executeProxyTurn({ request, workspaceId: wsId ?? null, principal })
      : await defaultExecuteTurn(plane, request);

    const scrubbed: LLMChatResponse = {
      ...response,
      content: dlp.scrub(response.content).sanitizedText,
      ...(response.reasoningContent !== undefined ? { reasoningContent: dlp.scrub(response.reasoningContent).sanitizedText } : {}),
    };

    try {
      const usage = scrubbed.usage;
      const now = new Date().toISOString();
      const entryId = `proxy-${randomUUID().slice(0, 12)}`;
      const attributedWs = wsId ? plane.resolveRuntime(wsId) : null;
      if (attributedWs && attributedWs.hasWorkspace) {
        attributedWs.usageRepo.recordUsage({
          id: entryId, timestamp: now, dateDay: now.slice(0, 10), dateMonth: now.slice(0, 7),
          projectId: attributedWs.projectId, conversationNodeId: 'daemon-proxy', apiKeyId,
          provider, requestedModelId: request.modelId, modelId: usage.resolvedModelId,
          wasModelSwapped: usage.resolvedModelId !== request.modelId, role: 'coder',
          inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
          cachedReadTokens: usage.cachedReadTokens ?? 0, cachedWriteTokens: usage.cachedWriteTokens ?? 0,
          reasoningTokens: usage.reasoningTokens ?? 0, totalTokens: usage.totalTokens,
          costUsd: usage.costUsd, latencyMs: 0, wasDeadEnd: false,
        });
      } else {
        plane.globalRegistry.quickChats.recordUsage({
          turnId: entryId, conversationId: 'proxy-unattributed', conversationTitle: 'Daemon Proxy (Unattributed)',
          timestamp: now, dateDay: now.slice(0, 10), dateMonth: now.slice(0, 7), apiKeyId,
          provider, requestedModelId: request.modelId, modelId: usage.resolvedModelId,
          inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
          cachedReadTokens: usage.cachedReadTokens ?? 0, cachedWriteTokens: usage.cachedWriteTokens ?? 0,
          reasoningTokens: usage.reasoningTokens ?? 0, totalTokens: usage.totalTokens,
          costUsd: usage.costUsd, latencyMs: 0,
        });
      }
    } catch { /* non-fatal metering */ }

    plane.eventBus.publish({
      topic: 'proxy.request',
      source: 'daemon-proxy',
      ...(wsId ? { workspaceId: wsId } : {}),
      payload: { provider, modelId: scrubbed.usage.resolvedModelId, costUsd: scrubbed.usage.costUsd, workspaceId: wsId ?? 'proxy-unattributed' },
    });

    sendJson(res, 200, isOpenAI ? formatOpenAIChatResponse(scrubbed) : formatAnthropicMessageResponse(scrubbed));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const status = err instanceof SyntaxError || err instanceof URIError ? 400 : /exceeds 8 MiB/i.test(msg) ? 413 : 502;
    sendJson(res, status, { error: { message: msg } });
  }
  return true;
}
