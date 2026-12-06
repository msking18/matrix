/**
 * @fileoverview IPC handlers for `apiTokens:*`, `webhooks:*`, and `api:getEndpoints`.
 */
import type { ApiIpcChannelMap } from '../../ipc/api-contracts.ts';
import { readLiveDaemonLock, resolveDaemonLockPath } from '../daemon/daemon-lock.ts';
import type { GlobalRegistryService } from '../registry/global-registry-service.ts';

type ApiChannels = keyof ApiIpcChannelMap;
type TypedApiHandlers = {
  [K in ApiChannels]: (req: ApiIpcChannelMap[K]['req']) => Promise<ApiIpcChannelMap[K]['res']>;
};

/** Builds typed IPC handlers for scoped API tokens, webhooks, and endpoint info. */
export function createApiIpcHandlers(deps: { globalRegistry: GlobalRegistryService }): TypedApiHandlers {
  const { globalRegistry } = deps;
  return {
    'apiTokens:list': async () => ({ tokens: globalRegistry.apiTokens.listTokens() }),
    'apiTokens:create': async (req) => globalRegistry.apiTokens.createToken(req),
    'apiTokens:revoke': async (req) => ({ revoked: globalRegistry.apiTokens.revokeToken(req.tokenId) }),
    'webhooks:list': async () => ({ webhooks: globalRegistry.webhooks.listWebhooks() }),
    'webhooks:create': async (req) => globalRegistry.webhooks.createWebhook(req),
    'webhooks:delete': async (req) => ({ deleted: globalRegistry.webhooks.deleteWebhook(req.hookId) }),
    'api:getEndpoints': async () => {
      const lock = readLiveDaemonLock(resolveDaemonLockPath());
      const baseUrl = lock ? `http://${lock.host}:${lock.port}` : 'http://127.0.0.1:4173';
      const wsBase = baseUrl.replace(/^http/, 'ws');
      return {
        baseUrl,
        openApiUrl: `${baseUrl}/api/v1/openapi.json`,
        mcpUrl: `${baseUrl}/api/v1/mcp`,
        eventsSseUrl: `${baseUrl}/api/v1/events`,
        eventsWsUrl: `${wsBase}/api/v1/events`,
        proxyOpenAiUrl: `${baseUrl}/proxy/v1`,
        proxyAnthropicUrl: `${baseUrl}/proxy`,
        daemonProxyEnabled: Boolean(globalRegistry.settings.getGlobalSettings().daemonProxyEnabled),
      };
    },
  };
}
