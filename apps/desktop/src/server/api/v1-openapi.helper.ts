/**
 * @fileoverview OpenAPI 3.1.0 specification generator for the Matrix Platform API (`/api/v1/openapi.json`).
 */
import { ALL_PERMISSION_SCOPES, MATRIX_VERSION } from '../../../../../packages/shared-types/src/index.ts';

/** Builds the OpenAPI 3.1.0 document describing all `/api/v1/*` and `/proxy/*` routes. */
export function buildOpenApiSpec(baseUrl: string): Record<string, unknown> {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Matrix Platform API',
      version: MATRIX_VERSION,
      description: 'Local-first, zero-trust Matrix Daemon REST, Event Bus, MCP Server, Webhook, and LLM Proxy API.',
    },
    servers: [{ url: baseUrl }],
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'Matrix Session or mtx_tok_* Scoped Token' },
      },
      schemas: {
        PermissionScope: { type: 'string', enum: [...ALL_PERMISSION_SCOPES] },
      },
    },
    security: [{ bearerAuth: [] }],
    paths: {
      '/api/v1/openapi.json': { get: { summary: 'Get OpenAPI 3.1 specification' } },
      '/api/v1/workspaces': { get: { summary: 'List open and registered workspaces' } },
      '/api/v1/finops': { get: { summary: 'Get FinOps usage and ROI summary' } },
      '/api/v1/hardware': { get: { summary: 'Get live hardware telemetry snapshot' } },
      '/api/v1/approvals': { get: { summary: 'List pending tool approvals' } },
      '/api/v1/approvals/{approvalId}/resolve': { post: { summary: 'Resolve a pending tool approval atomically' } },
      '/api/v1/tokens': { get: { summary: 'List scoped API tokens (session only)' }, post: { summary: 'Create scoped API token (session only)' } },
      '/api/v1/tokens/{tokenId}': { delete: { summary: 'Revoke scoped API token (session only)' } },
      '/api/v1/webhooks': { get: { summary: 'List webhooks (session only)' }, post: { summary: 'Create webhook (session only)' } },
      '/api/v1/webhooks/{hookId}': { delete: { summary: 'Delete webhook (session only)' }, post: { summary: 'Inbound HMAC webhook trigger' } },
      '/api/v1/events': { get: { summary: 'Subscribe to scope-filtered events (SSE or WebSocket upgrade)' } },
      '/api/v1/mcp': { post: { summary: 'Matrix-as-an-MCP-Server Streamable HTTP JSON-RPC endpoint' } },
      '/api/v1/workspaces/{wsId}/nodes': { get: { summary: 'List DAG nodes' }, post: { summary: 'Create DAG node' } },
      '/api/v1/workspaces/{wsId}/turns': { get: { summary: 'List node turns' }, post: { summary: 'Dispatch agent turn' } },
      '/api/v1/workspaces/{wsId}/turns/{runId}/stream': { get: { summary: 'Stream turn SSE events' } },
      '/api/v1/workspaces/{wsId}/turns/{runId}/abort': { post: { summary: 'Abort active turn' } },
      '/api/v1/workspaces/{wsId}/tasks': { get: { summary: 'List workspace tasks' }, post: { summary: 'Batch set workspace tasks' } },
      '/api/v1/workspaces/{wsId}/tasks/{taskId}': { patch: { summary: 'Update workspace task' } },
      '/api/v1/workspaces/{wsId}/swarms': { get: { summary: 'List swarms' }, post: { summary: 'Spawn swarm session' } },
      '/api/v1/workspaces/{wsId}/swarms/{swarmId}': { get: { summary: 'Get swarm details & feed' } },
      '/api/v1/workspaces/{wsId}/swarms/{swarmId}/abort': { post: { summary: 'Abort swarm session' } },
      '/api/v1/workspaces/{wsId}/mcp/servers': { get: { summary: 'List sanitized MCP servers' } },
      '/api/v1/workspaces/{wsId}/mcp/call': { post: { summary: 'Invoke an MCP tool' } },
      '/api/v1/workspaces/{wsId}/provenance/treemap': { get: { summary: 'Get provenance treemap' } },
      '/api/v1/workspaces/{wsId}/provenance/blame': { get: { summary: 'Get file provenance blame' } },
      '/api/v1/workspaces/{wsId}/automations': { get: { summary: 'List workspace automations' } },
      '/api/v1/workspaces/{wsId}/automations/{automationId}/run': { post: { summary: 'Trigger workspace automation' } },
      '/api/v1/plugins': { get: { summary: 'List installed plugins (session only)' } },
      '/api/v1/plugins/install': { post: { summary: 'Install a plugin (session only)' } },
      '/api/v1/plugins/{id}/enable': { post: { summary: 'Approve and enable a plugin (session only)' } },
      '/api/v1/plugins/{id}/disable': { post: { summary: 'Disable a plugin (session only)' } },
      '/api/v1/plugins/{id}': { delete: { summary: 'Uninstall a plugin (session only)' } },
      '/api/v1/plugins/{id}/panels/{panelId}': { get: { summary: 'Render sandboxed plugin UI panel HTML' } },
      '/proxy/v1/chat/completions': { post: { summary: 'Daemon Metered LLM Proxy (OpenAI compatible)' } },
      '/proxy/v1/messages': { post: { summary: 'Daemon Metered LLM Proxy (Anthropic compatible)' } },
    },
  };
}
