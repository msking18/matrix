/**
 * @fileoverview Global `/api/v1/*` route handlers (workspaces, finops, hardware, approvals, tokens).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthPrincipal, CreateApiTokenInput } from '../../../../../packages/shared-types/src/index.ts';
import type { BootstrappedControlPlane } from '../workspace/workspace-bootstrap.ts';
import { readJsonBody, sendJson } from '../http/http-utils.helper.ts';
import { requireScope, requireSessionPrincipal } from './api-auth.helper.ts';

/** Handles global `/api/v1/*` routes, returning `true` if matched. */
export async function handleV1GlobalRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  plane: BootstrappedControlPlane,
  principal: AuthPrincipal,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  const path = url.pathname;

  if (path === '/api/v1/workspaces' && method === 'GET') {
    if (!requireScope(res, principal, 'workspaces:read')) return true;
    const reg = plane.globalRegistry.listWorkspaces(true);
    sendJson(res, 200, { ok: true, open: plane.pool.listOpen(), registered: reg });
    return true;
  }

  if (path === '/api/v1/finops' && method === 'GET') {
    const wsId = url.searchParams.get('workspaceId') ?? undefined;
    if (!requireScope(res, principal, 'finops:read', wsId)) return true;
    const rawTf = url.searchParams.get('timeframe') ?? 'all';
    const timeframe = rawTf === 'daily' ? 'today' : rawTf === 'monthly' ? '30d' : rawTf;
    const nowIso = new Date().toISOString();
    const summary = await plane.router.handle('dashboard:getFinOpsSummary', { dateDay: nowIso.slice(0, 10), dateMonth: nowIso.slice(0, 7), timeframe: timeframe as never, workspaceId: wsId });
    sendJson(res, 200, { ok: true, summary });
    return true;
  }

  if (path === '/api/v1/hardware' && method === 'GET') {
    if (!requireScope(res, principal, 'workspaces:read')) return true;
    const telemetry = await plane.router.handle('dashboard:getHardwareTelemetry', undefined);
    sendJson(res, 200, { ok: true, telemetry });
    return true;
  }

  if (path === '/api/v1/approvals' && method === 'GET') {
    const wsId = url.searchParams.get('workspaceId') ?? undefined;
    if (!requireScope(res, principal, 'approvals:resolve', wsId)) return true;
    sendJson(res, 200, { ok: true, approvals: plane.approvalBroker.listPending(wsId) });
    return true;
  }

  const apprMatch = path.match(/^\/api\/v1\/approvals\/([^/]+)\/resolve$/);
  if (apprMatch && method === 'POST') {
    const approvalId = decodeURIComponent(apprMatch[1]);
    const existing = plane.approvalBroker.listPending().find((a) => a.approvalId === approvalId);
    if (!requireScope(res, principal, 'approvals:resolve', existing?.workspaceId)) return true;
    const body = (await readJsonBody(req)) as {
      approved?: boolean;
      action?: 'approve' | 'deny' | 'wait' | 'proceed' | 'fork_worktree' | 'compact' | 'full' | 'answer' | 'skip';
      alwaysAllow?: boolean;
      workingDir?: string;
      reason?: string;
      answer?: string;
      selectedOptions?: string[];
    };
    const result = plane.approvalBroker.resolveApprovalAtomic(approvalId, {
      approved: Boolean(body?.approved),
      ...(body?.action ? { action: body.action } : {}),
      ...(body?.alwaysAllow !== undefined ? { alwaysAllow: Boolean(body.alwaysAllow) } : {}),
      ...(typeof body?.workingDir === 'string' ? { workingDir: body.workingDir } : {}),
      ...(body?.reason ? { reason: String(body.reason) } : {}),
      ...(body?.answer !== undefined ? { answer: String(body.answer) } : {}),
      ...(Array.isArray(body?.selectedOptions) ? { selectedOptions: body.selectedOptions.map(String) } : {}),
    });
    sendJson(res, result.resolved ? 200 : 404, { ok: result.resolved, ...result });
    return true;
  }

  if (path === '/api/v1/tokens' && method === 'GET') {
    if (!requireSessionPrincipal(res, principal)) return true;
    sendJson(res, 200, { ok: true, tokens: plane.globalRegistry.apiTokens.listTokens() });
    return true;
  }

  if (path === '/api/v1/tokens' && method === 'POST') {
    if (!requireSessionPrincipal(res, principal)) return true;
    const body = (await readJsonBody(req)) as CreateApiTokenInput;
    const created = plane.globalRegistry.apiTokens.createToken(body);
    sendJson(res, 201, { ok: true, ...created });
    return true;
  }

  const tokMatch = path.match(/^\/api\/v1\/tokens\/([^/]+)$/);
  if (tokMatch && method === 'DELETE') {
    if (!requireSessionPrincipal(res, principal)) return true;
    const revoked = plane.globalRegistry.apiTokens.revokeToken(decodeURIComponent(tokMatch[1]));
    sendJson(res, revoked ? 200 : 404, { ok: revoked, tokenId: decodeURIComponent(tokMatch[1]) });
    return true;
  }

  return false;
}
