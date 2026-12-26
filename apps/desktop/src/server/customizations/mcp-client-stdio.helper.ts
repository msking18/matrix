/**
 * @fileoverview Normalized MCP protocol types and paginated RPC helpers shared by the stdio and
 * HTTP clients. The stdio process/session logic lives in `mcp-stdio-session.helper.ts`
 * (`apps/desktop`, ADR D12 & D14).
 */
import { MATRIX_VERSION } from '../../../../../packages/shared-types/src/index.ts';
export const DEFAULT_MCP_TIMEOUT_MS = 12_000;
export const MCP_INIT_PARAMS = { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'matrix', version: MATRIX_VERSION } };

export interface ProbedMcpTool {
  name: string; title?: string; description: string; inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>; annotations?: Record<string, unknown>;
}
export interface ProbedMcpResource { uri: string; name: string; description?: string; mimeType?: string; }
export interface ProbedMcpResourceTemplate { uriTemplate: string; name: string; description?: string; mimeType?: string; }
export interface ProbedMcpPrompt {
  name: string; description?: string; arguments?: Array<{ name: string; description?: string; required?: boolean }>;
}
export interface McpServerInspectResult {
  serverInfo?: Record<string, unknown>; capabilities?: Record<string, unknown>; instructions?: string;
  tools: ProbedMcpTool[]; resources: ProbedMcpResource[]; resourceTemplates: ProbedMcpResourceTemplate[]; prompts: ProbedMcpPrompt[];
}
export interface McpRpcClient {
  request(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  notify(method: string, params?: Record<string, unknown>): Promise<void> | void;
  serverInfo?: Record<string, unknown>; capabilities?: Record<string, unknown>; instructions?: string;
}
import type { SandboxPolicy } from '../../../../../packages/sandbox/src/index.ts';

export interface StdioMcpSessionOptions {
  command: string; args?: string[]; env?: Record<string, string>; cwd?: string; timeoutMs?: number;
  sandboxPolicy?: SandboxPolicy;
  onStderrLine?: (line: string) => void;
  onExit?: (code: number | null) => void;
}

/** Structured JSON-RPC error returned by an MCP server. */
export class McpRpcError extends Error {
  readonly code?: number;
  constructor(message: string, code?: number) { super(message); this.name = 'McpRpcError'; this.code = code; }
}

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const optStr = (v: unknown): string | undefined => typeof v === 'string' && v.trim() ? v.trim() : undefined;

export function normalizeProbedTools(raw: unknown): ProbedMcpTool[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((i): i is Record<string, unknown> => isRecord(i) && Boolean(optStr(i.name))).map((i) => {
    const name = String(i.name).trim();
    const inputSchema = isRecord(i.inputSchema) ? i.inputSchema : isRecord(i.parameters) ? i.parameters : isRecord(i.parametersSchema) ? i.parametersSchema : { type: 'object', properties: {} };
    return {
      name, ...(optStr(i.title) ? { title: optStr(i.title) } : {}), description: optStr(i.description) ?? name, inputSchema,
      ...(isRecord(i.outputSchema) ? { outputSchema: i.outputSchema } : {}), ...(isRecord(i.annotations) ? { annotations: i.annotations } : {}),
    };
  });
}

const mapUriItems = <K extends 'uri' | 'uriTemplate'>(raw: unknown, key: K) =>
  !Array.isArray(raw) ? [] : raw.filter((i): i is Record<string, unknown> => isRecord(i) && Boolean(optStr(i[key]))).map((i) => {
    const id = String(i[key]).trim();
    return { [key]: id, name: optStr(i.name) ?? id, ...(optStr(i.description) ? { description: optStr(i.description) } : {}), ...(optStr(i.mimeType) ? { mimeType: optStr(i.mimeType) } : {}) };
  });

export const normalizeProbedResources = (raw: unknown): ProbedMcpResource[] => mapUriItems(raw, 'uri') as unknown as ProbedMcpResource[];
export const normalizeProbedResourceTemplates = (raw: unknown): ProbedMcpResourceTemplate[] => mapUriItems(raw, 'uriTemplate') as unknown as ProbedMcpResourceTemplate[];

export function normalizeProbedPrompts(raw: unknown): ProbedMcpPrompt[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((i): i is Record<string, unknown> => isRecord(i) && Boolean(optStr(i.name))).map((i) => {
    const args = Array.isArray(i.arguments)
      ? i.arguments.filter((a): a is Record<string, unknown> => isRecord(a) && Boolean(optStr(a.name)))
        .map((a) => ({ name: String(a.name).trim(), ...(optStr(a.description) ? { description: optStr(a.description) } : {}), ...(typeof a.required === 'boolean' ? { required: a.required } : {}) }))
      : undefined;
    return { name: String(i.name).trim(), ...(optStr(i.description) ? { description: optStr(i.description) } : {}), ...(args ? { arguments: args } : {}) };
  });
}

/** Cursor-paginated MCP list helper (`tools/list`, `resources/list`, `prompts/list`, etc.). */
export async function listAllPaginated(rpc: McpRpcClient, method: string, field: string, maxPages = 20): Promise<unknown[]> {
  const all: unknown[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const res = await rpc.request(method, cursor ? { cursor } : {});
    if (Array.isArray(res[field])) all.push(...res[field]);
    const next = optStr(res.nextCursor);
    if (!next || next === cursor) break;
    cursor = next;
  }
  return all;
}

/** Collects tools, resources, resource templates, and prompts over an initialized MCP RPC client. */
export async function inspectViaRpc(rpc: McpRpcClient): Promise<McpServerInspectResult> {
  const caps = rpc.capabilities;
  const hasCaps = isRecord(caps) && Object.keys(caps).length > 0;
  const tryOpt = async (m: string, f: string): Promise<unknown[]> => { try { return await listAllPaginated(rpc, m, f); } catch { return []; } };
  let rawTools: unknown[] = [];
  try { rawTools = await listAllPaginated(rpc, 'tools/list', 'tools'); }
  catch (err) { if (!(hasCaps && !('tools' in caps) && err instanceof McpRpcError && err.code === -32601)) throw err; }
  const wantRes = !hasCaps || Boolean(caps.resources), wantPrompts = !hasCaps || Boolean(caps.prompts);
  return {
    ...(rpc.serverInfo ? { serverInfo: rpc.serverInfo } : {}), ...(rpc.capabilities ? { capabilities: rpc.capabilities } : {}),
    ...(rpc.instructions ? { instructions: rpc.instructions } : {}),
    tools: normalizeProbedTools(rawTools),
    resources: normalizeProbedResources(wantRes ? await tryOpt('resources/list', 'resources') : []),
    resourceTemplates: normalizeProbedResourceTemplates(wantRes ? await tryOpt('resources/templates/list', 'resourceTemplates') : []),
    prompts: normalizeProbedPrompts(wantPrompts ? await tryOpt('prompts/list', 'prompts') : []),
  };
}

