/**
 * @fileoverview Public entrypoint for `@matrix/sdk`.
 */
export { MatrixClient } from './matrix-client.ts';
export {
  MatrixApiError,
  type ApiTokenRecord,
  type CreateApiTokenInput,
  type CreateApiTokenResult,
  type EventSubscribeOptions,
  type MatrixClientOptions,
  type MatrixSdkEvent,
  type PermissionScope,
  type SdkCreateWebhookInput,
  type SdkWebhookRecord,
} from './sdk-types.ts';
