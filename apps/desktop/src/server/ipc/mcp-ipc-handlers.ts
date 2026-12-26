/**
 * @fileoverview Typed IPC handlers for MCP registry CRUD, live inspection,
 * per-tool enable/disable toggles, and DLP-scrubbed tool/resource/prompt execution.
 */
import { spawn } from 'node:child_process';
import type { WorkbenchIpcChannelMap } from '../../ipc/ipc-contracts.ts';
import type { GlobalRegistryService } from '../registry/global-registry-service.ts';
import type { WorkspaceRuntime } from '../workspace/workspace-runtime.ts';
import { makeMcpToolKey, type WorkspaceSettings } from '../workspace/workspace-settings-store.ts';
import { browserPreviewStore, captureBrowserScreenshot, isBrowserMcpServer } from '../customizations/browser-preview.helper.ts';
import { findHeadlessChromeBinary, runHeadlessDumpDom } from '../turns/browser/headless-browser.helper.ts';
import { runElectronOffscreenBrowse } from '../turns/browser/electron-browser-fallback.helper.ts';
import { assertPublicResolvedDns, isHostBlockedByPolicy } from '../turns/browser/browser-policy.helper.ts';
import { isLoopbackHostname, normalizeBrowserViewport, validateUserBrowserUrl } from '../turns/browser/browser-viewport.helper.ts';
import { closeServerInAllPools } from '../customizations/mcp-session-pool.helper.ts';
import { sealImportCandidateSecrets } from '../customizations/mcp-vault-secrets.helper.ts';
import {
  importSelectedMcpServers, parseRawMcpJson, sanitizeImportCandidate, scanImportSources,
  type McpImportCandidate, type SanitizedMcpImportCandidate,
} from '../customizations/mcp-import-wizard.helper.ts';

/** MCP IPC channels exposed by {@link createMcpIpcHandlers}. */
export type McpIpcChannels =
  | 'mcp:upsertServer' | 'mcp:deleteServer' | 'mcp:probeTools' | 'mcp:inspectServer'
  | 'mcp:setToolEnabled' | 'mcp:callTool' | 'mcp:readResource' | 'mcp:getPrompt'
  | 'mcp:scanImportSources' | 'mcp:parseImportJson' | 'mcp:importServers'
  | 'mcp:getDiagnostics' | 'mcp:getLogs' | 'mcp:restartServer'
  | 'browser:getState' | 'browser:refreshFrame' | 'browser:navigate' | 'browser:setViewport' | 'browser:setHeadless' | 'browser:popOut';

type McpTypedHandlers = {
  [K in McpIpcChannels]: (req: WorkbenchIpcChannelMap[K]['req']) => Promise<WorkbenchIpcChannelMap[K]['res']>;
};

const getWs = (rt: WorkspaceRuntime): WorkspaceSettings | undefined => (rt.hasWorkspace ? rt.workspaceSettingsStore.getSettings() : undefined);

function resolveHostCandidates(
  rt: WorkspaceRuntime,
  candidates: readonly (McpImportCandidate | SanitizedMcpImportCandidate)[],
): McpImportCandidate[] {
  const needsHost = candidates.some((c) => c && c.source !== 'raw-json' && (!('env' in c && c.env) || !('headers' in c && c.headers)));
  const hostList = needsHost
    ? scanImportSources({ homeDir: rt.mcpRegistry.getHomeDir(), workspaceDir: rt.workspaceDir || undefined }, rt.mcpRegistry)
    : [];
  return candidates.map((c) => {
    if (!c || c.source === 'raw-json') return c as McpImportCandidate;
    const host = hostList.find((h) => h.source === c.source && h.serverId === c.serverId && (!c.configPath || h.configPath === c.configPath))
      ?? hostList.find((h) => h.source === c.source && h.serverId === c.serverId);
    if (!host) return c as McpImportCandidate;
    const rec = c as Partial<McpImportCandidate>;
    return { ...host, ...c, env: rec.env ?? host.env, headers: rec.headers ?? host.headers };
  });
}

/** Builds typed IPC handlers for all `mcp:*` control-plane channels. */
export function createMcpIpcHandlers(deps: { getRuntime: () => WorkspaceRuntime; globalRegistry?: GlobalRegistryService }): McpTypedHandlers {
  const { getRuntime, globalRegistry } = deps;
  const execOpts = (rt: WorkspaceRuntime, serverId: string, timeoutMs?: number) => {
    const ws = getWs(rt);
    return {
      timeoutMs, dlpFirewall: rt.dlpFirewall,
      trustedWorkspaceServers: ws?.trustedWorkspaceMcpServers,
      workspaceTrusted: Boolean(ws?.trustedWorkspaceMcpServers?.includes(serverId)),
    };
  };

  return {
    'mcp:upsertServer': async (req) => {
      const rt = getRuntime(), saved = rt.mcpRegistry.upsertServer(req);
      if (req.enabled === true && rt.hasWorkspace) {
        const ws = rt.workspaceSettingsStore.getSettings();
        if (ws.disabledMcpServers.includes(req.serverId)) {
          rt.workspaceSettingsStore.updateSettings({ disabledMcpServers: ws.disabledMcpServers.filter((id) => id !== req.serverId) });
        }
      }
      return rt.mcpRegistry.getServer(req.serverId, getWs(rt)) ?? saved;
    },
    'mcp:deleteServer': async (req) => getRuntime().mcpRegistry.deleteServer(req),
    'mcp:probeTools': async (req) => {
      const rt = getRuntime();
      return rt.mcpRegistry.probeServerTools({ ...req, trustedWorkspaceServers: getWs(rt)?.trustedWorkspaceMcpServers });
    },
    'mcp:inspectServer': async (req) => {
      const rt = getRuntime();
      if (req.trustWorkspaceServer === true && rt.hasWorkspace) {
        const ws = rt.workspaceSettingsStore.getSettings();
        const trusted = new Set(ws.trustedWorkspaceMcpServers ?? []);
        if (!trusted.has(req.serverId)) {
          trusted.add(req.serverId);
          rt.workspaceSettingsStore.updateSettings({ trustedWorkspaceMcpServers: [...trusted] });
        }
      }
      const ws = getWs(rt);
      return rt.mcpRegistry.inspectServer(req.serverId, {
        timeoutMs: req.timeoutMs, trustWorkspaceServer: req.trustWorkspaceServer,
        trustedWorkspaceServers: ws?.trustedWorkspaceMcpServers, workspaceOverlay: ws, dlpFirewall: rt.dlpFirewall,
      });
    },
    'mcp:setToolEnabled': async (req) => {
      const rt = getRuntime(), key = makeMcpToolKey(req.serverId, req.toolName);
      if (req.scope === 'global') {
        rt.mcpRegistry.setToolEnabled(req.serverId, req.toolName, req.enabled, 'global');
        if (req.enabled && rt.hasWorkspace) {
          const ws = rt.workspaceSettingsStore.getSettings();
          if (ws.disabledMcpTools.includes(key)) {
            rt.workspaceSettingsStore.updateSettings({ disabledMcpTools: ws.disabledMcpTools.filter((k) => k !== key) });
          }
        }
      } else if (rt.hasWorkspace) {
        const ws = rt.workspaceSettingsStore.getSettings(), next = new Set(ws.disabledMcpTools ?? []);
        if (req.enabled) next.delete(key); else next.add(key);
        rt.workspaceSettingsStore.updateSettings({ disabledMcpTools: [...next] });
        if (req.enabled || req.scope === 'workspace') rt.mcpRegistry.setToolEnabled(req.serverId, req.toolName, req.enabled, req.scope);
      } else {
        rt.mcpRegistry.setToolEnabled(req.serverId, req.toolName, req.enabled, req.scope);
      }
      const updated = rt.mcpRegistry.getServer(req.serverId, getWs(rt));
      if (!updated) throw new Error(`Unknown MCP server "${req.serverId}".`);
      return updated;
    },
    'mcp:callTool': async (req) => {
      const rt = getRuntime();
      return rt.mcpRegistry.callTool(req.serverId, req.toolName, req.arguments ?? {}, { ...execOpts(rt, req.serverId, req.timeoutMs), reapprove: req.reapprove });
    },
    'mcp:readResource': async (req) => {
      const rt = getRuntime();
      return rt.mcpRegistry.readResource(req.serverId, req.uri, execOpts(rt, req.serverId, req.timeoutMs));
    },
    'mcp:getPrompt': async (req) => {
      const rt = getRuntime();
      return rt.mcpRegistry.getPrompt(req.serverId, req.name, req.arguments, execOpts(rt, req.serverId, req.timeoutMs));
    },
    'mcp:scanImportSources': async (req) => {
      const rt = getRuntime();
      const all = scanImportSources({ homeDir: rt.mcpRegistry.getHomeDir(), workspaceDir: rt.workspaceDir || undefined }, rt.mcpRegistry);
      return { candidates: (req?.includeDisabled ? all : all.filter((c) => c.enabled !== false)).map(sanitizeImportCandidate) };
    },
    'mcp:parseImportJson': async (req) => {
      const rt = getRuntime();
      return { candidates: parseRawMcpJson(req.rawJson, { existingIds: rt.mcpRegistry.listCatalog().map((s) => s.serverId) }) };
    },
    'mcp:importServers': async (req) => {
      const rt = getRuntime();
      if (!Array.isArray(req?.candidates)) throw new Error('Invalid MCP import request: "candidates" must be an array.');
      const resolved = resolveHostCandidates(rt, req.candidates);
      const vault = req.migrateSecrets !== false ? (globalRegistry?.vault ?? rt.mcpRegistry.getVaultStore()) : undefined;
      const ready = vault
        ? await sealImportCandidateSecrets(resolved, { selectedIds: req.selectedIds, vaultSecrets: vault.secrets, dlpFirewall: vault.dlpFirewall })
        : resolved;
      return importSelectedMcpServers(rt.mcpRegistry, ready, { scope: req.scope, selectedIds: req.selectedIds });
    },
    'mcp:getDiagnostics': async (req) => ({ diagnostics: getRuntime().mcpRegistry.getDiagnostics(req?.serverId) }),
    'mcp:getLogs': async (req) => ({ serverId: req.serverId, logs: getRuntime().mcpRegistry.getLogs(req.serverId, req?.limit) }),
    'mcp:restartServer': async (req) => getRuntime().mcpRegistry.restartServer(req.serverId),
    'browser:getState': async () => browserPreviewStore.getState() as unknown as Record<string, unknown>,
    'browser:navigate': async (req) => {
      const rt = getRuntime();
      const cpPort = Number(process.env.MATRIX_PORT || '4173');
      const parsed = validateUserBrowserUrl(req?.url ?? '', cpPort);
      const url = parsed.toString();
      const browserSafety = globalRegistry?.settings?.getGlobalSettings?.()?.browserSafety;
      if (!isLoopbackHostname(parsed.hostname)) {
        const blk = isHostBlockedByPolicy(parsed.hostname, browserSafety?.networkBlocklist, browserSafety?.networkAllowlist);
        if (blk.blocked) return browserPreviewStore.setActionDone('matrix-browser', { url, error: blk.reason ?? 'Blocked by network policy.' }) as unknown as Record<string, unknown>;
        await assertPublicResolvedDns(parsed.hostname);
      }
      if (req?.width || req?.height || req?.preset || req?.deviceScaleFactor) {
        browserPreviewStore.setViewport(normalizeBrowserViewport(req));
      }
      const st = browserPreviewStore.setActionStart('matrix-browser', 'navigate', { url });
      const vp = { width: st.viewportWidth, height: st.viewportHeight, deviceScaleFactor: st.deviceScaleFactor };
      try {
        const chromePath = findHeadlessChromeBinary(browserSafety);
        let frameDataUrl: string | undefined;
        if (chromePath) {
          const res = await runHeadlessDumpDom(chromePath, url, { captureScreenshot: true, viewport: vp, ephemeralSessions: browserSafety?.ephemeralSessions });
          frameDataUrl = res.screenshotDataUrl;
        }
        if (!frameDataUrl) {
          const elRes = await runElectronOffscreenBrowse({ url, captureScreenshot: true, viewport: vp, networkBlocklist: browserSafety?.networkBlocklist, networkAllowlist: browserSafety?.networkAllowlist, ephemeralSessions: browserSafety?.ephemeralSessions }).catch(() => null);
          frameDataUrl = elRes?.screenshotDataUrl;
        }
        return browserPreviewStore.setActionDone('matrix-browser', { url, frameDataUrl: frameDataUrl ?? null, error: frameDataUrl ? null : 'Could not capture screenshot (no Chrome/Edge/Chromium binary available)' }) as unknown as Record<string, unknown>;
      } catch (err) {
        return browserPreviewStore.setActionDone('matrix-browser', { url, error: err instanceof Error ? err.message : String(err) }) as unknown as Record<string, unknown>;
      }
    },
    'browser:refreshFrame': async (req) => {
      const rt = getRuntime();
      const st = browserPreviewStore.getState();
      const sid = req?.serverId || st.serverId || rt.mcpRegistry.listCatalog().find((s) => isBrowserMcpServer(s.serverId))?.serverId;
      if ((!sid || sid === 'matrix-browser') && st.currentUrl) {
        const browserSafety = globalRegistry?.settings?.getGlobalSettings?.()?.browserSafety;
        const vp = { width: st.viewportWidth, height: st.viewportHeight, deviceScaleFactor: st.deviceScaleFactor };
        const chromePath = findHeadlessChromeBinary(browserSafety);
        const res = chromePath
          ? await runHeadlessDumpDom(chromePath, st.currentUrl, { captureScreenshot: true, viewport: vp, ephemeralSessions: browserSafety?.ephemeralSessions })
          : await runElectronOffscreenBrowse({ url: st.currentUrl, captureScreenshot: true, viewport: vp, ephemeralSessions: browserSafety?.ephemeralSessions }).catch(() => null);
        return browserPreviewStore.setActionDone('matrix-browser', { url: st.currentUrl, frameDataUrl: res?.screenshotDataUrl ?? null, error: res?.screenshotDataUrl ? null : 'No screenshot frame returned' }) as unknown as Record<string, unknown>;
      }
      if (!sid) return st as unknown as Record<string, unknown>;
      const cap = await captureBrowserScreenshot((tn, a) => rt.mcpRegistry.callTool(sid, tn, a, execOpts(rt, sid, 10_000)), st.pageId);
      return browserPreviewStore.setActionDone(sid, { frameDataUrl: cap.frameDataUrl, pageId: cap.pageId, error: cap.frameDataUrl ? null : 'No screenshot frame returned' }) as unknown as Record<string, unknown>;
    },
    'browser:setViewport': async (req) => {
      const rt = getRuntime();
      const vp = normalizeBrowserViewport(req);
      const next = browserPreviewStore.setViewport(vp);
      const sid = req?.serverId || next.serverId;
      if (sid && sid !== 'matrix-browser' && isBrowserMcpServer(sid)) {
        await rt.mcpRegistry.callTool(sid, 'resize_page', { width: vp.width, height: vp.height }, execOpts(rt, sid, 8_000)).catch(() => undefined);
        const cap = await captureBrowserScreenshot((tn, a) => rt.mcpRegistry.callTool(sid, tn, a, execOpts(rt, sid, 10_000)), next.pageId);
        return browserPreviewStore.setActionDone(sid, { frameDataUrl: cap.frameDataUrl, pageId: cap.pageId }) as unknown as Record<string, unknown>;
      }
      if (next.currentUrl) {
        const browserSafety = globalRegistry?.settings?.getGlobalSettings?.()?.browserSafety;
        const chromePath = findHeadlessChromeBinary(browserSafety);
        if (chromePath) {
          const res = await runHeadlessDumpDom(chromePath, next.currentUrl, { captureScreenshot: true, viewport: vp, ephemeralSessions: browserSafety?.ephemeralSessions }).catch(() => null);
          if (res?.screenshotDataUrl) return browserPreviewStore.setActionDone('matrix-browser', { url: next.currentUrl, frameDataUrl: res.screenshotDataUrl }) as unknown as Record<string, unknown>;
        }
      }
      return next as unknown as Record<string, unknown>;
    },
    'browser:setHeadless': async (req) => {
      const rt = getRuntime();
      const next = browserPreviewStore.setHeadless(Boolean(req?.headless));
      const sid = req?.serverId || next.serverId || rt.mcpRegistry.listCatalog().find((s) => isBrowserMcpServer(s.serverId))?.serverId;
      if (sid) closeServerInAllPools(sid);
      return next as unknown as Record<string, unknown>;
    },
    'browser:popOut': async (req) => {
      const rawUrl = (req?.url || browserPreviewStore.getState().currentUrl || '').trim();
      let parsed: URL;
      try { parsed = new URL(rawUrl); } catch { return { ok: false }; }
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || /[\r\n\0]/.test(rawUrl)) return { ok: false };
      const url = parsed.toString();
      if (process.versions?.electron) {
        try { const { shell } = await import('electron'); await shell.openExternal(url); return { ok: true, url }; }
        catch { /* fall through to OS launcher */ }
      }
      try {
        const [cmd, args] = process.platform === 'win32'
          ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
          : process.platform === 'darwin'
            ? ['open', [url]]
            : ['xdg-open', [url]];
        const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true, shell: false });
        child.on('error', () => { /* non-fatal */ });
        child.unref();
        return { ok: true, url };
      } catch { return { ok: false, url }; }
    },
  };
}
