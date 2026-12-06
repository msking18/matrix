/**
 * @fileoverview Workspace-scoped `/api/v1/workspaces/:wsId/{nodes,turns,tasks}` route handlers.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthPrincipal } from '../../../../../packages/shared-types/src/index.ts';
import type { BootstrappedControlPlane } from '../workspace/workspace-bootstrap.ts';
import type { WorkspaceRuntime } from '../workspace/workspace-runtime.ts';
import { readJsonBody, sendJson } from '../http/http-utils.helper.ts';
import { handleTurnSseStream } from '../http/sse-turn-route.ts';
import { requireScope } from './api-auth.helper.ts';

/** Handles `/nodes`, `/turns`, and `/tasks` under `/api/v1/workspaces/:wsId/`. */
export async function handleV1WorkspaceCoreRoute(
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

  if (subPath === '/nodes' && method === 'GET') {
    if (!requireScope(res, principal, 'turns:read', wsId)) return true;
    sendJson(res, 200, { ok: true, nodes: rt.dagRepo.getWorkspaceGraph(rt.projectId).nodes });
    return true;
  }

  if (subPath === '/nodes' && method === 'POST') {
    if (!requireScope(res, principal, 'turns:write', wsId)) return true;
    const body = (await readJsonBody(req)) as Record<string, unknown>;
    const created = rt.projectGraph.createConversationNode(rt.dagRepo, rt.projectId, body as never, rt.turnsRepo);
    sendJson(res, 201, { ok: true, ...created });
    return true;
  }

  if (subPath === '/turns' && method === 'GET') {
    if (!requireScope(res, principal, 'turns:read', wsId)) return true;
    const nodeId = url.searchParams.get('nodeId')?.trim();
    if (!nodeId) { sendJson(res, 400, { ok: false, error: 'Missing required query param: nodeId' }); return true; }
    sendJson(res, 200, { ok: true, turns: rt.turnsRepo.listTurns(rt.projectId, nodeId) });
    return true;
  }

  if (subPath === '/turns' && method === 'POST') {
    if (!requireScope(res, principal, 'turns:write', wsId)) return true;
    const body = (await readJsonBody(req)) as Record<string, unknown>;
    const started = await plane.turnRunner.startTurn({ ...(body as never), workspaceId: wsId, mode: 'project' });
    sendJson(res, 202, { ok: true, ...started });
    return true;
  }

  const streamMatch = subPath.match(/^\/turns\/([^/]+)\/stream$/);
  if (streamMatch && method === 'GET') {
    if (!requireScope(res, principal, 'turns:read', wsId)) return true;
    const runId = decodeURIComponent(streamMatch[1]);
    if (!handleTurnSseStream(req, res, runId, plane.turnRunner)) {
      sendJson(res, 404, { ok: false, error: `Unknown turn run "${runId}"` });
    }
    return true;
  }

  const abortMatch = subPath.match(/^\/turns\/([^/]+)\/abort$/);
  if (abortMatch && method === 'POST') {
    if (!requireScope(res, principal, 'turns:write', wsId)) return true;
    const runId = decodeURIComponent(abortMatch[1]);
    const aborted = Boolean(await plane.turnRunner.abortRun(runId));
    sendJson(res, 200, { ok: true, runId, aborted });
    return true;
  }

  if (subPath === '/tasks' && method === 'GET') {
    if (!requireScope(res, principal, 'tasks:read', wsId)) return true;
    const nodeId = url.searchParams.get('nodeId') ?? undefined;
    const status = url.searchParams.get('status') ?? undefined;
    const tasks = rt.tasksRepo.listTasks({
      projectId: rt.projectId,
      ...(nodeId !== undefined ? { nodeId: nodeId || null } : {}),
      ...(status ? { status: status as never } : {}),
    });
    sendJson(res, 200, { ok: true, tasks });
    return true;
  }

  if (subPath === '/tasks' && method === 'POST') {
    if (!requireScope(res, principal, 'tasks:write', wsId)) return true;
    const body = (await readJsonBody(req)) as { nodeId?: string | null; tasks?: unknown[] };
    const tasks = rt.tasksRepo.setTasks({ projectId: rt.projectId, nodeId: body.nodeId ?? null, tasks: (body.tasks ?? []) as never });
    sendJson(res, 200, { ok: true, tasks });
    return true;
  }

  const taskMatch = subPath.match(/^\/tasks\/([^/]+)$/);
  if (taskMatch && method === 'PATCH') {
    if (!requireScope(res, principal, 'tasks:write', wsId)) return true;
    const body = (await readJsonBody(req)) as Record<string, unknown>;
    const task = rt.tasksRepo.updateTask(decodeURIComponent(taskMatch[1]), body as never);
    sendJson(res, 200, { ok: true, task });
    return true;
  }

  return false;
}
