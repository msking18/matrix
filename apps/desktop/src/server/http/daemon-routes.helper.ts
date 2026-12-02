/**
 * @fileoverview Authenticated `/api/daemon/status` and `/api/daemon/shutdown` HTTP route handlers.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { BootstrappedControlPlane } from '../workspace/workspace-bootstrap.ts';
import { isAllowedOrigin, sendJson } from './http-utils.helper.ts';

/** Runtime dependencies required by {@link handleDaemonRoute}. */
export interface DaemonRouteContext {
  plane: BootstrappedControlPlane;
  startedAt: string;
  getStatus?: () => Record<string, unknown>;
  onShutdown: () => Promise<void> | void;
}

/** Handles `/api/daemon/status` and `/api/daemon/shutdown`, returning `true` if matched. */
export function handleDaemonRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  port: number,
  ctx: DaemonRouteContext,
): boolean {
  if (url.pathname === '/api/daemon/status') {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      sendJson(res, 405, { ok: false, error: 'Method not allowed; use GET /api/daemon/status' });
      return true;
    }
    if (!isAllowedOrigin(req, port)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden cross-origin daemon status request' });
      return true;
    }
    const extra = ctx.getStatus ? ctx.getStatus() : {};
    sendJson(res, 200, {
      ok: true,
      pid: process.pid,
      startedAt: ctx.startedAt,
      activeTurns: ctx.plane.turnRunner?.getActiveTurnCount() ?? 0,
      workspaces: ctx.plane.pool.listOpen(),
      ...extra,
    });
    return true;
  }

  if (url.pathname === '/api/daemon/shutdown') {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      sendJson(res, 405, { ok: false, error: 'Method not allowed; use POST /api/daemon/shutdown' });
      return true;
    }
    if (!isAllowedOrigin(req, port)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden cross-origin daemon shutdown request' });
      return true;
    }
    let scheduled = false;
    res.once('finish', () => {
      if (scheduled) return;
      scheduled = true;
      setTimeout(() => { void ctx.onShutdown(); }, 15).unref?.();
    });
    sendJson(res, 200, { ok: true, stopping: true, pid: process.pid });
    return true;
  }

  return false;
}
