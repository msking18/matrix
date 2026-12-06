/**
 * @fileoverview `/api/v1/plugins*` REST management routes and sandboxed UI panel HTML serving.
 */
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthPrincipal, PermissionScope, PluginScope } from '../../../../../packages/shared-types/src/index.ts';
import { readJsonBody, sendJson } from '../http/http-utils.helper.ts';
import { resolveContainedPluginPath } from '../plugins/plugin-manifest.helper.ts';
import type { BootstrappedControlPlane } from '../workspace/workspace-bootstrap.ts';
import { requireScope, requireSessionPrincipal } from './api-auth.helper.ts';

const PANEL_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:;";

/** Handles `/api/v1/plugins*` HTTP routes, returning `true` if matched. */
export async function handleV1PluginsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  plane: BootstrappedControlPlane,
  principal: AuthPrincipal,
  baseUrl: string,
): Promise<boolean> {
  if (!url.pathname.startsWith('/api/v1/plugins')) return false;
  const method = (req.method ?? 'GET').toUpperCase();
  const wsId = url.searchParams.get('workspaceId')?.trim();
  const wsDir = wsId ? plane.resolveRuntime(wsId).workspaceDir : undefined;

  const panelMatch = url.pathname.match(/^\/api\/v1\/plugins\/([^/]+)\/panels\/([^/]+)$/);
  if (panelMatch && method === 'GET') {
    if (!requireScope(res, principal, 'ui:panel')) return true;
    const pluginId = decodeURIComponent(panelMatch[1]);
    const panelId = decodeURIComponent(panelMatch[2]);
    const plugin = plane.pluginManager.listPlugins(wsDir).find((p) => p.id === pluginId || p.key === pluginId);
    if (!plugin || !plugin.enabled || plugin.status !== 'ACTIVE') {
      sendJson(res, 404, { ok: false, error: `Active plugin "${pluginId}" not found` });
      return true;
    }
    const panel = plugin.manifest.contributes.uiPanels?.find((x) => x.id === panelId);
    if (!panel) { sendJson(res, 404, { ok: false, error: `Unknown panel "${panelId}"` }); return true; }
    const htmlPath = resolveContainedPluginPath(plugin.installDir, panel.htmlPath);
    const html = readFileSync(htmlPath, 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': PANEL_CSP,
      'X-Frame-Options': 'SAMEORIGIN',
      'Cache-Control': 'no-store',
    });
    res.end(html);
    return true;
  }

  if (!requireSessionPrincipal(res, principal)) return true;

  if (url.pathname === '/api/v1/plugins' && method === 'GET') {
    sendJson(res, 200, { ok: true, plugins: plane.pluginManager.listPlugins(wsDir) });
    return true;
  }

  if (url.pathname === '/api/v1/plugins/install' && method === 'POST') {
    const body = (await readJsonBody(req)) as {
      source?: string; scope?: PluginScope; workspaceId?: string; symlink?: boolean; autoApprove?: boolean;
    };
    const targetWsDir = body.workspaceId ? plane.resolveRuntime(body.workspaceId).workspaceDir : wsDir;
    const record = await plane.pluginManager.installPlugin({
      source: String(body.source ?? ''),
      scope: body.scope ?? 'global',
      workspaceDir: targetWsDir,
      symlink: body.symlink,
      autoApprove: body.autoApprove,
    });
    if (record.tier === 2 && record.enabled && record.status === 'ACTIVE') {
      await plane.pluginHost.startPlugin(record, baseUrl);
    }
    sendJson(res, 201, { ok: true, plugin: record });
    return true;
  }

  const enableMatch = url.pathname.match(/^\/api\/v1\/plugins\/([^/]+)\/enable$/);
  if (enableMatch && method === 'POST') {
    const keyOrId = decodeURIComponent(enableMatch[1]);
    const body = (await readJsonBody(req)) as { approvedPermissions?: PermissionScope[] };
    const record = plane.pluginManager.approveAndEnable(keyOrId, body.approvedPermissions, wsDir);
    if (record.tier === 2) await plane.pluginHost.startPlugin(record, baseUrl);
    sendJson(res, 200, { ok: true, plugin: record });
    return true;
  }

  const disableMatch = url.pathname.match(/^\/api\/v1\/plugins\/([^/]+)\/disable$/);
  if (disableMatch && method === 'POST') {
    const keyOrId = decodeURIComponent(disableMatch[1]);
    const record = plane.pluginManager.disablePlugin(keyOrId, wsDir);
    await plane.pluginHost.stopPlugin(record.key);
    sendJson(res, 200, { ok: true, plugin: record });
    return true;
  }

  const delMatch = url.pathname.match(/^\/api\/v1\/plugins\/([^/]+)$/);
  if (delMatch && method === 'DELETE') {
    const keyOrId = decodeURIComponent(delMatch[1]);
    const existing = plane.pluginManager.listPlugins(wsDir).find((p) => p.key === keyOrId || p.id === keyOrId);
    if (existing) await plane.pluginHost.stopPlugin(existing.key);
    const removed = plane.pluginManager.uninstallPlugin(keyOrId, wsDir).removed;
    sendJson(res, removed ? 200 : 404, { ok: removed, id: keyOrId });
    return true;
  }

  return false;
}
