/**
 * @fileoverview Master `/api/v1/*` HTTP router dispatching OpenAPI, global, workspace,
 * event stream, MCP server, and webhook routes with zero-trust scope enforcement.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthPrincipal } from '../../../../../packages/shared-types/src/index.ts';
import type { BootstrappedControlPlane } from '../workspace/workspace-bootstrap.ts';
import type { WorkspaceRuntime } from '../workspace/workspace-runtime.ts';
import { isAllowedOrigin, sendJson } from '../http/http-utils.helper.ts';
import { buildOpenApiSpec } from './v1-openapi.helper.ts';
import { handleV1GlobalRoute } from './v1-global-routes.ts';
import { handleV1WorkspaceCoreRoute } from './v1-workspace-routes.ts';
import { handleV1WorkspaceExtraRoute } from './v1-workspace-extra-routes.ts';
import { handleV1EventsSse } from './ws-events-server.ts';
import { handleMatrixMcpHttpRequest } from './matrix-mcp-server.ts';
import { handleInboundWebhookTrigger, handleWebhookManagementRoute } from './v1-webhooks-route.ts';
import { handleV1PluginsRoute } from './v1-plugins-route.ts';

/** Context required by {@link handleV1ApiRequest}. */
export interface V1RouterContext {
  plane: BootstrappedControlPlane;
  principal: AuthPrincipal | null;
  port: number;
  baseUrl: string;
}

/** Handles all `/api/v1/*` requests, returning `true` if the path prefix matched. */
export async function handleV1ApiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: V1RouterContext,
): Promise<boolean> {
  if (!url.pathname.startsWith('/api/v1')) return false;
  if (!isAllowedOrigin(req, ctx.port)) {
    sendJson(res, 403, { ok: false, error: 'Forbidden cross-origin API request' });
    return true;
  }

  try {
    if (await handleInboundWebhookTrigger(req, res, url, ctx.plane)) return true;

    if (!ctx.principal) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized: missing or invalid API credential' });
      return true;
    }

    if (url.pathname === '/api/v1/openapi.json' && (req.method ?? 'GET').toUpperCase() === 'GET') {
      sendJson(res, 200, buildOpenApiSpec(ctx.baseUrl));
      return true;
    }

    if (url.pathname === '/api/v1/events' && (req.method ?? 'GET').toUpperCase() === 'GET') {
      handleV1EventsSse(req, res, url, ctx.plane.eventBus, ctx.principal);
      return true;
    }

    if (url.pathname === '/api/v1/mcp') {
      await handleMatrixMcpHttpRequest(req, res, ctx.plane, ctx.principal, ctx.baseUrl);
      return true;
    }

    if (await handleWebhookManagementRoute(req, res, url, ctx.plane, ctx.principal)) return true;
    if (await handleV1PluginsRoute(req, res, url, ctx.plane, ctx.principal, ctx.baseUrl)) return true;
    if (await handleV1GlobalRoute(req, res, url, ctx.plane, ctx.principal)) return true;

    const wsMatch = url.pathname.match(/^\/api\/v1\/workspaces\/([^/]+)(\/.*)$/);
    if (wsMatch) {
      const wsId = decodeURIComponent(wsMatch[1]);
      const subPath = wsMatch[2];
      let rt: WorkspaceRuntime;
      try {
        rt = ctx.plane.resolveRuntime(wsId);
      } catch {
        sendJson(res, 404, { ok: false, error: `Unknown workspace "${wsId}"` });
        return true;
      }
      if (!rt.hasWorkspace) {
        sendJson(res, 404, { ok: false, error: `Unknown workspace "${wsId}"` });
        return true;
      }
      if (await handleV1WorkspaceCoreRoute(req, res, url, subPath, wsId, rt, ctx.plane, ctx.principal)) return true;
      if (await handleV1WorkspaceExtraRoute(req, res, url, subPath, wsId, rt, ctx.plane, ctx.principal)) return true;
    }

    sendJson(res, 404, { ok: false, error: `Unknown API route: ${req.method} ${url.pathname}` });
    return true;
  } catch (err) {
    sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    return true;
  }
}
