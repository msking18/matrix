/**
 * @fileoverview Backwards-compatible MCP probe facade and protocol client re-exports
 * (`apps/desktop`, ADR D12 & D14).
 */
import type { McpToolSchemaInput } from '../../ipc/harness-contracts.ts';
import {
  DEFAULT_MCP_TIMEOUT_MS, listAllPaginated, McpRpcError,
  type McpRpcClient, type McpServerInspectResult, type ProbedMcpPrompt,
  type ProbedMcpResource, type ProbedMcpResourceTemplate, type ProbedMcpTool,
  type StdioMcpSessionOptions,
} from './mcp-client-stdio.helper.ts';
import {
  callStdioMcpTool, getStdioMcpPrompt, inspectStdioMcpServer, readStdioMcpResource, runStdioMcpSession,
} from './mcp-stdio-session.helper.ts';
import {
  callHttpMcpTool, getHttpMcpPrompt, inspectHttpMcpServer, parseJsonRpcHttpBody,
  parseSseBlocks, readHttpMcpResource, runHttpMcpSession,
  type HttpMcpSessionOptions, type HttpMcpTransport, type SseEventBlock,
} from './mcp-client-http.helper.ts';

/** Normalized MCP tool descriptor backwards-compatible with {@link McpToolSchemaInput}. */
export interface McpToolDefinition extends McpToolSchemaInput {
  name: string;
  title?: string;
  description: string;
  parametersSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

const toMcpToolDefinitions = (tools: readonly ProbedMcpTool[]): McpToolDefinition[] =>
  tools.map((t) => ({
    name: t.name,
    ...(t.title ? { title: t.title } : {}),
    description: t.description,
    parametersSchema: t.inputSchema,
    ...(t.outputSchema ? { outputSchema: t.outputSchema } : {}),
    ...(t.annotations ? { annotations: t.annotations } : {}),
  }));

/** Probes a stdio MCP server via clean-room env + optional server `env` and returns paginated tool schemas. */
export async function probeStdioMcpTools(
  command: string,
  args: string[] = [],
  timeoutMs = DEFAULT_MCP_TIMEOUT_MS,
  env?: Record<string, string>,
): Promise<McpToolDefinition[]> {
  const result = await inspectStdioMcpServer({ command, args, timeoutMs, env });
  return toMcpToolDefinitions(result.tools);
}

/** Probes a Streamable HTTP or Legacy SSE MCP server and returns paginated tool schemas. */
export async function probeHttpMcpTools(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = DEFAULT_MCP_TIMEOUT_MS,
  transport?: HttpMcpTransport,
): Promise<McpToolDefinition[]> {
  const result = await inspectHttpMcpServer({ url, headers, timeoutMs, transport });
  return toMcpToolDefinitions(result.tools);
}

export {
  callHttpMcpTool,
  callStdioMcpTool,
  DEFAULT_MCP_TIMEOUT_MS,
  getHttpMcpPrompt,
  getStdioMcpPrompt,
  inspectHttpMcpServer,
  inspectStdioMcpServer,
  listAllPaginated,
  McpRpcError,
  parseJsonRpcHttpBody,
  parseSseBlocks,
  readHttpMcpResource,
  readStdioMcpResource,
  runHttpMcpSession,
  runStdioMcpSession,
  type HttpMcpSessionOptions,
  type HttpMcpTransport,
  type McpRpcClient,
  type McpServerInspectResult,
  type ProbedMcpPrompt,
  type ProbedMcpResource,
  type ProbedMcpResourceTemplate,
  type ProbedMcpTool,
  type SseEventBlock,
  type StdioMcpSessionOptions,
};
