/**
 * @fileoverview IPC channel contracts for managing scoped API tokens, webhooks,
 * and Platform API / MCP / Daemon Proxy endpoint metadata (`#3`).
 */
import type {
  ApiTokenRecord,
  CreateApiTokenInput,
  CreateApiTokenResult,
} from '../../../../packages/shared-types/src/index.ts';
import type { CreateWebhookInput, CreateWebhookResult, WebhookRecord } from '../server/registry/webhooks-store.ts';

export interface ApiEndpointsInfo {
  baseUrl: string;
  openApiUrl: string;
  mcpUrl: string;
  eventsSseUrl: string;
  eventsWsUrl: string;
  proxyOpenAiUrl: string;
  proxyAnthropicUrl: string;
  daemonProxyEnabled: boolean;
}

export interface ApiIpcChannelMap {
  'apiTokens:list': { req: undefined; res: { tokens: ApiTokenRecord[] } };
  'apiTokens:create': { req: CreateApiTokenInput; res: CreateApiTokenResult };
  'apiTokens:revoke': { req: { tokenId: string }; res: { revoked: boolean } };
  'webhooks:list': { req: undefined; res: { webhooks: WebhookRecord[] } };
  'webhooks:create': { req: CreateWebhookInput; res: CreateWebhookResult };
  'webhooks:delete': { req: { hookId: string }; res: { deleted: boolean } };
  'api:getEndpoints': { req: undefined; res: ApiEndpointsInfo };
}
