/**
 * @fileoverview Workspace-scoped `/api/v1/workspaces/:wsId/{swarms,mcp,provenance,automations}` routes.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthPrincipal } from '../../../../../packages/shared-types/src/index.ts';
import type { BootstrappedControlPlane } from '../workspace/workspace-bootstrap.ts';
import type { WorkspaceRuntime } from '../workspace/workspace-runtime.ts';
import { readJsonBody, sendJson } from '../http/http-utils.helper.ts';
import { requireScope } from './api-auth.helper.ts';

/** Handles `/swarms`, `/mcp`, `/provenance`, and `/automations` under `/api/v1/workspaces/:wsId/`. */
export async function handleV1WorkspaceExtraRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  subPath: string,
  wsId: string,
  rt: WorkspaceRuntime,
  plane: BootstrappedControlPlane,
  principal: AuthPrincipal,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();

  if (subPath === '/swarms' && method === 'GET') {
    if (!requireScope(res, principal, 'swarms:read', wsId)) return true;
    const parentNodeId = url.searchParams.get('parentNodeId') ?? undefined;
    sendJson(res, 200, { ok: true, swarms: rt.swarmOrchestrator.listSwarms(parentNodeId) });
    return true;
  }

  if (subPath === '/swarms' && method === 'POST') {
    if (!requireScope(res, principal, 'swarms:write', wsId)) return true;
    const body = (await readJsonBody(req)) as Record<string, unknown>;
    const swarm = await rt.swarmOrchestrator.spawnSwarm({ ...(body as never), projectId: rt.projectId });
    sendJson(res, 201, { ok: true, swarm });
    return true;
  }

  const swarmGet = subPath.match(/^\/swarms\/([^/]+)$/);
  if (swarmGet && method === 'GET') {
    if (!requireScope(res, principal, 'swarms:read', wsId)) return true;
    const swarmId = decodeURIComponent(swarmGet[1]);
    const swarm = rt.swarmOrchestrator.getSwarm(swarmId);
    if (!swarm) { sendJson(res, 404, { ok: false, error: `Unknown swarm "${swarmId}"` }); return true; }
    const messages = rt.swarmMailbox ? rt.swarmMailbox.listSwarmFeed(rt.projectId, swarmId) : [];
    sendJson(res, 200, { ok: true, swarm, messages });
    return true;
  }

  const swarmAbort = subPath.match(/^\/swarms\/([^/]+)\/abort$/);
  if (swarmAbort && method === 'POST') {
    if (!requireScope(res, principal, 'swarms:write', wsId)) return true;
    const swarmId = decodeURIComponent(swarmAbort[1]);
    const result = await rt.swarmOrchestrator.cancelSwarm(swarmId);
    sendJson(res, 200, { ok: result.ok, swarmId });
    return true;
  }

  if (subPath === '/mcp/servers' && method === 'GET') {
    if (!requireScope(res, principal, 'mcp:invoke', wsId)) return true;
    const servers = rt.mcpRegistry.listServers(rt.workspaceSettingsStore.getSettings());
    sendJson(res, 200, { ok: true, servers });
    return true;
  }

  if (subPath === '/mcp/call' && method === 'POST') {
    if (!requireScope(res, principal, 'mcp:invoke', wsId)) return true;
    const body = (await readJsonBody(req)) as { serverId?: string; toolName?: string; args?: Record<string, unknown> };
    if (!body?.serverId || !body?.toolName) {
      sendJson(res, 400, { ok: false, error: 'serverId and toolName are required' });
      return true;
    }
    const result = await rt.mcpRegistry.callTool(body.serverId, body.toolName, body.args ?? {}, { dlpFirewall: rt.dlpFirewall });
    sendJson(res, result.ok ? 200 : 400, { ok: result.ok, result });
    return true;
  }

  if (subPath === '/provenance/treemap' && method === 'GET') {
    if (!requireScope(res, principal, 'provenance:read', wsId)) return true;
    sendJson(res, 200, { ok: true, treemap: plane.getProvenanceTreemap(wsId) });
    return true;
  }

  if (subPath === '/provenance/blame' && method === 'GET') {
    if (!requireScope(res, principal, 'provenance:read', wsId)) return true;
    const filePath = url.searchParams.get('filePath') ?? url.searchParams.get('file') ?? undefined;
    sendJson(res, 200, { ok: true, blame: plane.getProvenanceBlame(filePath, wsId) });
    return true;
  }

  if (subPath === '/automations' && method === 'GET') {
    if (!requireScope(res, principal, 'automations:trigger', wsId)) return true;
    sendJson(res, 200, { ok: true, automations: rt.automations.listAutomations() });
    return true;
  }

  const autoRun = subPath.match(/^\/automations\/([^/]+)\/run$/);
  if (autoRun && method === 'POST') {
    if (!requireScope(res, principal, 'automations:trigger', wsId)) return true;
    const body = (await readJsonBody(req)) as { nodeId?: string; input?: string };
    const startedAt = new Date().toISOString();
    const result = await rt.automations.invokeAutomation({
      automationId: decodeURIComponent(autoRun[1]),
      parentNodeId: body?.nodeId ?? 'api-trigger',
      ...(typeof body?.input === 'string' ? { input: body.input } : {}),
    });
    try {
      plane.globalRegistry.automationInbox.recordRun({
        scheduleId: null,
        workspaceId: wsId,
        workflowId: result.automation.id,
        workflowName: result.automation.title,
        status: result.status,
        summary: result.reportSummary,
        generatedTaskIds: result.generatedTaskIds,
        costUsd: result.costUsd,
        totalTokens: result.totalTokens,
        durationMs: result.durationMs,
        startedAt,
        completedAt: new Date().toISOString(),
      });
    } catch { /* non-fatal inbox log */ }
    sendJson(res, 200, { ok: true, result });
    return true;
  }

  return false;
}
