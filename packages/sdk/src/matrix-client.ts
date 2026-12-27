/**
 * @fileoverview Typed `@matrix/sdk` HTTP, MCP, and Event Bus client for Matrix Daemon (`/api/v1/*`).
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { connectEventsWebSocket, subscribeSseStream } from './sdk-events.helper.ts';
import {
  MatrixApiError,
  type ApiTokenRecord,
  type CreateApiTokenInput,
  type CreateApiTokenResult,
  type EventSubscribeOptions,
  type MatrixClientOptions,
  type MatrixSdkEvent,
  type SdkCreateWebhookInput,
  type SdkWebhookRecord,
} from './sdk-types.ts';

/** Typed client for Matrix Platform API (`/api/v1/*`). */
export class MatrixClient {
  readonly baseUrl: string;
  readonly token: string;
  private readonly fetchFn: typeof fetch;

  constructor(options: MatrixClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.token = options.token.trim();
    this.fetchFn = options.fetchFn ?? fetch;
  }

  /** Creates a `MatrixClient` from the local `daemon.json` lock file. */
  static fromDaemonLock(lockPath?: string): MatrixClient {
    const target = lockPath
      ? resolve(lockPath)
      : process.env.MATRIX_DAEMON_LOCK_PATH?.trim() || join(homedir(), '.matrix', 'daemon.json');
    if (!existsSync(target)) throw new Error(`Matrix daemon lock file not found: ${target}`);
    const lock = JSON.parse(readFileSync(target, 'utf8')) as { host: string; port: number; sessionToken: string };
    return new MatrixClient({ baseUrl: `http://${lock.host}:${lock.port}`, token: lock.sessionToken });
  }

  private async req<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}` };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await this.fetchFn(`${this.baseUrl}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = (data as { error?: string })?.error ?? `HTTP ${res.status} on ${method} ${path}`;
      throw new MatrixApiError(res.status, msg, data);
    }
    return data as T;
  }

  getOpenApiSpec() { return this.req<Record<string, unknown>>('GET', '/api/v1/openapi.json'); }
  listWorkspaces() { return this.req<{ ok: true; open: Array<Record<string, unknown>>; registered: { active: Array<Record<string, unknown>>; archived: Array<Record<string, unknown>> } }>('GET', '/api/v1/workspaces'); }
  getFinOps(opts?: { workspaceId?: string; timeframe?: 'live' | 'today' | '7d' | '30d' | 'daily' | 'monthly' | 'all' }) {
    const q = new URLSearchParams();
    if (opts?.workspaceId) q.set('workspaceId', opts.workspaceId);
    if (opts?.timeframe) q.set('timeframe', opts.timeframe);
    const qs = q.toString();
    return this.req<{ ok: true; summary: Record<string, unknown> }>('GET', `/api/v1/finops${qs ? `?${qs}` : ''}`);
  }
  getHardware() { return this.req<{ ok: true; telemetry: Record<string, unknown> }>('GET', '/api/v1/hardware'); }
  listApprovals(wsId?: string) { return this.req<{ ok: true; approvals: unknown[] }>('GET', `/api/v1/approvals${wsId ? `?workspaceId=${encodeURIComponent(wsId)}` : ''}`); }
  resolveApproval(approvalId: string, decision: Record<string, unknown>) { return this.req('POST', `/api/v1/approvals/${encodeURIComponent(approvalId)}/resolve`, decision); }

  listTokens() { return this.req<{ ok: true; tokens: ApiTokenRecord[] }>('GET', '/api/v1/tokens'); }
  createToken(input: CreateApiTokenInput) { return this.req<{ ok: true } & CreateApiTokenResult>('POST', '/api/v1/tokens', input); }
  revokeToken(tokenId: string) { return this.req<{ ok: boolean; tokenId: string }>('DELETE', `/api/v1/tokens/${encodeURIComponent(tokenId)}`); }

  listWebhooks() { return this.req<{ ok: true; webhooks: SdkWebhookRecord[] }>('GET', '/api/v1/webhooks'); }
  createWebhook(input: SdkCreateWebhookInput) { return this.req<{ ok: true; record: SdkWebhookRecord; plaintextSecret: string }>('POST', '/api/v1/webhooks', input); }
  deleteWebhook(hookId: string) { return this.req<{ ok: boolean; hookId: string }>('DELETE', `/api/v1/webhooks/${encodeURIComponent(hookId)}`); }

  listNodes(wsId: string) { return this.req<{ ok: true; nodes: Array<Record<string, unknown>> }>('GET', `/api/v1/workspaces/${encodeURIComponent(wsId)}/nodes`); }
  createNode(wsId: string, input: Record<string, unknown>) { return this.req('POST', `/api/v1/workspaces/${encodeURIComponent(wsId)}/nodes`, input); }
  dispatchTurn(wsId: string, input: Record<string, unknown>) { return this.req('POST', `/api/v1/workspaces/${encodeURIComponent(wsId)}/turns`, input); }
  abortTurn(wsId: string, runId: string) { return this.req('POST', `/api/v1/workspaces/${encodeURIComponent(wsId)}/turns/${encodeURIComponent(runId)}/abort`); }

  listTasks(wsId: string, filter?: { nodeId?: string; status?: string }) {
    const q = new URLSearchParams();
    if (filter?.nodeId !== undefined) q.set('nodeId', filter.nodeId);
    if (filter?.status) q.set('status', filter.status);
    const qs = q.toString();
    return this.req<{ ok: true; tasks: Array<Record<string, unknown>> }>('GET', `/api/v1/workspaces/${encodeURIComponent(wsId)}/tasks${qs ? `?${qs}` : ''}`);
  }
  setTasks(wsId: string, input: { nodeId?: string | null; tasks: unknown[] }) { return this.req<{ ok: true; tasks: unknown[] }>('POST', `/api/v1/workspaces/${encodeURIComponent(wsId)}/tasks`, input); }
  updateTask(wsId: string, taskId: string, patch: Record<string, unknown>) { return this.req<{ ok: true; task: Record<string, unknown> }>('PATCH', `/api/v1/workspaces/${encodeURIComponent(wsId)}/tasks/${encodeURIComponent(taskId)}`, patch); }

  listSwarms(wsId: string) { return this.req<{ ok: true; swarms: unknown[] }>('GET', `/api/v1/workspaces/${encodeURIComponent(wsId)}/swarms`); }
  spawnSwarm(wsId: string, input: Record<string, unknown>) { return this.req('POST', `/api/v1/workspaces/${encodeURIComponent(wsId)}/swarms`, input); }
  getSwarm(wsId: string, swarmId: string) { return this.req('GET', `/api/v1/workspaces/${encodeURIComponent(wsId)}/swarms/${encodeURIComponent(swarmId)}`); }
  abortSwarm(wsId: string, swarmId: string) { return this.req('POST', `/api/v1/workspaces/${encodeURIComponent(wsId)}/swarms/${encodeURIComponent(swarmId)}/abort`); }

  listMcpServers(wsId: string) { return this.req('GET', `/api/v1/workspaces/${encodeURIComponent(wsId)}/mcp/servers`); }
  callMcpTool(wsId: string, input: { serverId: string; toolName: string; args?: Record<string, unknown> }) { return this.req('POST', `/api/v1/workspaces/${encodeURIComponent(wsId)}/mcp/call`, input); }

  getProvenanceTreemap(wsId: string) { return this.req('GET', `/api/v1/workspaces/${encodeURIComponent(wsId)}/provenance/treemap`); }
  getProvenanceBlame(wsId: string, filePath?: string) {
    const qs = filePath ? `?filePath=${encodeURIComponent(filePath)}` : '';
    return this.req('GET', `/api/v1/workspaces/${encodeURIComponent(wsId)}/provenance/blame${qs}`);
  }

  listAutomations(wsId: string) {
    return this.req<{ ok: true; automations: Array<Record<string, unknown>> }>('GET', `/api/v1/workspaces/${encodeURIComponent(wsId)}/automations`);
  }
  runAutomation(wsId: string, automationId: string, opts?: { nodeId?: string; input?: string }) {
    return this.req<{ ok: true; result: Record<string, unknown> }>(
      'POST',
      `/api/v1/workspaces/${encodeURIComponent(wsId)}/automations/${encodeURIComponent(automationId)}/run`,
      opts ?? {},
    );
  }

  listPlugins(wsId?: string) {
    const qs = wsId ? `?workspaceId=${encodeURIComponent(wsId)}` : '';
    return this.req<{ ok: true; plugins: Array<Record<string, unknown>> }>('GET', `/api/v1/plugins${qs}`);
  }
  installPlugin(input: { source: string; scope?: 'global' | 'workspace'; workspaceId?: string; symlink?: boolean; autoApprove?: boolean }) {
    return this.req<{ ok: true; plugin: Record<string, unknown> }>('POST', '/api/v1/plugins/install', input);
  }
  enablePlugin(id: string, approvedPermissions?: string[], wsId?: string) {
    const qs = wsId ? `?workspaceId=${encodeURIComponent(wsId)}` : '';
    return this.req<{ ok: true; plugin: Record<string, unknown> }>('POST', `/api/v1/plugins/${encodeURIComponent(id)}/enable${qs}`, {
      ...(approvedPermissions ? { approvedPermissions } : {}),
    });
  }
  disablePlugin(id: string, wsId?: string) {
    const qs = wsId ? `?workspaceId=${encodeURIComponent(wsId)}` : '';
    return this.req<{ ok: true; plugin: Record<string, unknown> }>('POST', `/api/v1/plugins/${encodeURIComponent(id)}/disable${qs}`, {});
  }
  uninstallPlugin(id: string, wsId?: string) {
    const qs = wsId ? `?workspaceId=${encodeURIComponent(wsId)}` : '';
    return this.req<{ ok: boolean; id: string }>('DELETE', `/api/v1/plugins/${encodeURIComponent(id)}${qs}`);
  }

  callMatrixMcp(method: string, params?: Record<string, unknown>, id: string | number = 1) {
    return this.req<{ jsonrpc: '2.0'; id: string | number | null; result?: unknown; error?: { code: number; message: string } }>('POST', '/api/v1/mcp', { jsonrpc: '2.0', id, method, params });
  }

  subscribeEventsSse(opts: EventSubscribeOptions = {}): AsyncGenerator<MatrixSdkEvent> {
    return subscribeSseStream(this.baseUrl, this.token, opts, this.fetchFn);
  }

  connectEventsWs(opts: EventSubscribeOptions = {}, onEvent?: (evt: MatrixSdkEvent) => void): WebSocket {
    return connectEventsWebSocket(this.baseUrl, this.token, opts, onEvent);
  }
}
