/**
 * @fileoverview IPC handlers for `plugins:*` lifecycle, permission approval, legacy import, and UI panels.
 */
import { readFileSync } from 'node:fs';
import type { PluginsIpcChannelMap } from '../../ipc/plugins-contracts.ts';
import { importSelectedMcpServers, parseRawMcpJson } from '../customizations/mcp-import-wizard.helper.ts';
import { sealImportCandidateSecrets } from '../customizations/mcp-vault-secrets.helper.ts';
import type { PluginManagerService } from '../plugins/plugin-manager-service.ts';
import type { PluginProcessHost } from '../plugins/plugin-process-host.ts';
import type { GlobalRegistryService } from '../registry/global-registry-service.ts';
import type { WorkspaceRuntime } from '../workspace/workspace-runtime.ts';

type PluginChannels = keyof PluginsIpcChannelMap;
type TypedPluginHandlers = {
  [K in PluginChannels]: (req: PluginsIpcChannelMap[K]['req']) => Promise<PluginsIpcChannelMap[K]['res']>;
};

/** Builds typed IPC handlers for `plugins:*` channels. */
export function createPluginsIpcHandlers(deps: {
  getRuntime: (workspaceId?: string) => WorkspaceRuntime;
  pluginManager: PluginManagerService;
  pluginHost?: PluginProcessHost;
  globalRegistry?: GlobalRegistryService;
}): TypedPluginHandlers {
  const wsDirFor = (wsId?: string) => {
    try {
      const rt = deps.getRuntime(wsId);
      return rt.hasWorkspace ? rt.workspaceDir : undefined;
    } catch { return undefined; }
  };

  return {
    'plugins:list': async (req) => ({ plugins: deps.pluginManager.listPlugins(wsDirFor(req?.workspaceId)) }),

    'plugins:install': async (req) => {
      const wsDir = wsDirFor(req.workspaceId);
      const plugin = await deps.pluginManager.installPlugin({
        source: req.source,
        scope: req.scope ?? 'global',
        workspaceDir: wsDir,
        symlink: req.symlink,
        autoApprove: req.autoApprove,
      });
      if (plugin.tier === 2 && plugin.enabled && plugin.status === 'ACTIVE') {
        await deps.pluginHost?.startPlugin(plugin);
      }
      return { plugin };
    },

    'plugins:approveEnable': async (req) => {
      const plugin = deps.pluginManager.approveAndEnable(req.pluginKey, req.approvedPermissions, wsDirFor(req.workspaceId));
      if (plugin.tier === 2) await deps.pluginHost?.startPlugin(plugin);
      return { plugin };
    },

    'plugins:disable': async (req) => {
      const plugin = deps.pluginManager.disablePlugin(req.pluginKey, wsDirFor(req.workspaceId));
      await deps.pluginHost?.stopPlugin(plugin.key);
      return { plugin };
    },

    'plugins:uninstall': async (req) => {
      const wsDir = wsDirFor(req.workspaceId);
      const existing = deps.pluginManager.listPlugins(wsDir).find((p) => p.key === req.pluginKey || p.id === req.pluginKey);
      if (existing) await deps.pluginHost?.stopPlugin(existing.key);
      return deps.pluginManager.uninstallPlugin(req.pluginKey, wsDir);
    },

    'plugins:scanExternal': async () => ({ candidates: deps.pluginManager.scanExternalPlugins() }),
    'plugins:importLegacy': async (req) => {
      const res = deps.pluginManager.importLegacyPlugins(req?.candidateIds);
      let mcpImportedCount = 0;
      if (req?.importMcp !== false) {
        const rt = deps.getRuntime();
        const vault = deps.globalRegistry?.vault ?? rt.mcpRegistry.getVaultStore();
        for (const item of res.imported) {
          if (!item.mcpConfigPath) continue;
          try {
            const rawJson = readFileSync(item.mcpConfigPath, 'utf8');
            const parsed = parseRawMcpJson(rawJson, { existingIds: rt.mcpRegistry.listCatalog().map((s) => s.serverId) });
            const ready = vault ? await sealImportCandidateSecrets(parsed, { vaultSecrets: vault.secrets, dlpFirewall: vault.dlpFirewall }) : parsed;
            const mcpRes = importSelectedMcpServers(rt.mcpRegistry, ready, { scope: 'global' });
            mcpImportedCount += mcpRes.imported.length;
          } catch { /* non-fatal companion MCP import error */ }
        }
      }
      return { ...res, mcpImportedCount };
    },

    'plugins:listPanels': async (req) => {
      const c = deps.pluginManager.collectTier1Contributions(wsDirFor(req?.workspaceId));
      return {
        panels: c.uiPanels.map((p) => ({
          id: p.id,
          title: p.title,
          htmlPath: p.htmlPath,
          slot: p.slot,
          pluginId: p.pluginId,
          pluginKey: p.pluginId,
          panelUrl: `/api/v1/plugins/${encodeURIComponent(p.pluginId)}/panels/${encodeURIComponent(p.id)}`,
        })),
      };
    },
  };
}
