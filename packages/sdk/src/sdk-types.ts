/**
 * @fileoverview Shared request/response and event types for `@matrix/sdk`.
 */
import type {
  ApiTokenRecord,
  CreateApiTokenInput,
  CreateApiTokenResult,
  PermissionScope,
} from '../../shared-types/src/index.ts';

export type { ApiTokenRecord, CreateApiTokenInput, CreateApiTokenResult, PermissionScope };

/** Options for constructing a {@link MatrixClient}. */
export interface MatrixClientOptions {
  baseUrl: string;
  token: string;
  fetchFn?: typeof fetch;
}

/** Envelope emitted by Matrix DaemonEventBus SSE and WebSocket streams. */
export interface MatrixSdkEvent<T = Record<string, unknown>> {
  id: string;
  timestamp: string;
  workspaceId?: string;
  topic: string;
  source: string;
  payload: T;
}

/** Subscription filter options for SSE and WebSocket streams. */
export interface EventSubscribeOptions {
  topics?: string[] | '*';
  workspaceId?: string;
  lastEventId?: string;
  signal?: AbortSignal;
}

/** Webhook record metadata returned by `/api/v1/webhooks`. */
export interface SdkWebhookRecord {
  id: string;
  name: string;
  direction: 'inbound' | 'outbound';
  workspaceId: string | null;
  automationId: string | null;
  targetUrl: string | null;
  topics: string[];
  enabled: boolean;
  createdAt: string;
}

/** Input payload for creating a webhook. */
export interface SdkCreateWebhookInput {
  name: string;
  direction: 'inbound' | 'outbound';
  workspaceId?: string | null;
  automationId?: string | null;
  targetUrl?: string | null;
  topics?: string[];
  enabled?: boolean;
}

/** HTTP error thrown by `MatrixClient` when the daemon returns non-2xx. */
export class MatrixApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.name = 'MatrixApiError';
    this.status = status;
    this.body = body;
  }
}
