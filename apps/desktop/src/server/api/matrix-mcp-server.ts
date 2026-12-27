/**
 * @fileoverview Matrix-as-an-MCP-Server Streamable HTTP JSON-RPC 2.0 handler (`POST /api/v1/mcp`).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { MATRIX_VERSION, type AuthPrincipal } from '../../../../../packages/shared-types/src/index.ts';
import { readJsonBody, sendJson } from '../http/http-utils.helper.ts';
import type { BootstrappedControlPlane } from '../workspace/workspace-bootstrap.ts';
import { hasScope } from './api-auth.helper.ts';
import { executeMatrixMcpTool, MATRIX_MCP_TOOLS, McpForbiddenError } from './matrix-mcp-tools.helper.ts';

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function rpcOk(id: string | number | null | undefined, result: unknown) {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

function rpcErr(id: string | number | null | undefined, code: number, message: string) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

/** Dispatches a single MCP JSON-RPC 2.0 request against `plane` under `principal`. */
export async function dispatchMatrixMcpRpc(
  req: JsonRpcRequest,
  plane: BootstrappedControlPlane,
  principal: AuthPrincipal,
  baseUrl: string,
): Promise<Record<string, unknown>> {
  const method = req.method ?? '';
  if (method === 'initialize') {
    return rpcOk(req.id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'matrix-platform-mcp', version: MATRIX_VERSION },
    });
  }
  if (method === 'notifications/initialized' || method === 'ping') {
    return rpcOk(req.id, {});
  }
  if (method === 'tools/list') {
    const tools = MATRIX_MCP_TOOLS.filter((t) => hasScope(principal, t.requiredScope)).map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    }));
    return rpcOk(req.id, { tools });
  }
  if (method === 'tools/call') {
    const name = typeof req.params?.name === 'string' ? req.params.name : '';
    const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
    try {
      const output = await executeMatrixMcpTool(name, args, plane, principal, baseUrl);
      const rawText = JSON.stringify(output, null, 2);
      const scrubbed = plane.globalRegistry.vault.dlpFirewall.scrub(rawText).sanitizedText;
      return rpcOk(req.id, { content: [{ type: 'text', text: scrubbed }] });
    } catch (err) {
      if (err instanceof McpForbiddenError) return rpcErr(req.id, -32003, err.message);
      return rpcErr(req.id, -32602, err instanceof Error ? err.message : String(err));
    }
  }
  return rpcErr(req.id, -32601, `Method not found: ${method}`);
}

/** HTTP handler for `POST /api/v1/mcp`. */
export async function handleMatrixMcpHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  plane: BootstrappedControlPlane,
  principal: AuthPrincipal,
  baseUrl: string,
): Promise<void> {
  if ((req.method ?? 'GET').toUpperCase() !== 'POST') {
    res.setHeader('Allow', 'POST');
    sendJson(res, 405, { ok: false, error: 'Method not allowed; use POST /api/v1/mcp' });
    return;
  }
  const body = (await readJsonBody(req)) as JsonRpcRequest;
  const response = await dispatchMatrixMcpRpc(body, plane, principal, baseUrl);
  sendJson(res, 200, response);
}
