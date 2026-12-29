/**
 * @fileoverview IPC handler factory for Customizations (`customizations:*`, `mcp:*`,
 * `skills:*`), Memory (`memory:*`), Automations (`automation:*`), and Vault (`vault:*`) channels.
 */
import type { WorkbenchIpcChannelMap } from '../../ipc/ipc-contracts.ts';
import { discoverModelsForStoredKey, listAvailableModels, listKeyModels, updateOrDeleteVaultKey } from '../workspace/bootstrap-helpers.ts';
import { resolveConfiguredDefaultModel } from '../registry/default-model.helper.ts';
import type { GlobalRegistryService } from '../registry/global-registry-service.ts';
import { searchGroupedProjectMemories } from '../customizations/memory-groups.helper.ts';
import type { WorkspaceRuntime } from '../workspace/workspace-runtime.ts';
import { createMcpIpcHandlers, type McpIpcChannels } from './mcp-ipc-handlers.ts';

/** Dependencies injected into {@link createCustomizationsIpcHandlers}. */
export interface CustomizationsIpcHandlerDeps {
  getRuntime: () => WorkspaceRuntime;
  globalRegistry: GlobalRegistryService;
}

type CustomizationsChannels =
  | McpIpcChannels
  | 'customizations:getCatalog'
  | 'memory:reopenDeadEnd'
  | 'memory:searchAll'
  | 'skills:upsert'
  | 'skills:delete'
  | 'skills:read'
  | 'automation:list'
  | 'automation:create'
  | 'automation:update'
  | 'automation:delete'
  | 'automation:invoke'
  | 'vault:updateKey'
  | 'vault:deleteKey'
  | 'vault:discoverModels'
  | 'vault:listAvailableModels'
  | 'vault:listKeyModels'
  | 'vault:setModelPreferences'
  | 'vault:bulkSetModelVisibility';

type TypedHandlers = {
  [K in CustomizationsChannels]: (req: WorkbenchIpcChannelMap[K]['req']) => Promise<WorkbenchIpcChannelMap[K]['res']>;
};

/** Builds typed IPC handlers for customizations, MCP, skills, memory, automations, and vault models. */
export function createCustomizationsIpcHandlers(deps: CustomizationsIpcHandlerDeps): TypedHandlers {
  const { getRuntime, globalRegistry } = deps;
  return {
    'customizations:getCatalog': async () => getRuntime().scanner.getCatalog(),
    'memory:reopenDeadEnd': async (req) => {
      const deadEnd = getRuntime().scanner.reopenDeadEnd(req.deadEndId, req.reason);
      return { reopened: deadEnd !== null, deadEnd };
    },
    'memory:searchAll': async (req) => {
      const rt = getRuntime();
      return searchGroupedProjectMemories({ activeWorkspaceDir: rt.workspaceDir, recentWorkspaces: globalRegistry.listWorkspaces(false).active, input: req, agMemoryDataDir: rt.scanner.getAgMemoryDataDir?.() });
    },
    ...createMcpIpcHandlers({ getRuntime, globalRegistry }),
    'skills:upsert': async (req) => getRuntime().skillsManager.upsertSkill(req),
    'skills:delete': async (req) => getRuntime().skillsManager.deleteSkill(req),
    'skills:read': async (req) => getRuntime().skillsManager.readSkill(req),
    'automation:list': async () => getRuntime().automations.listAutomations(),
    'automation:create': async (req) => getRuntime().automations.createAutomation(req),
    'automation:update': async (req) => getRuntime().automations.updateAutomation(req),
    'automation:delete': async (req) => getRuntime().automations.deleteAutomation(req.automationId),
    'automation:invoke': async (req) => getRuntime().automations.invokeAutomation(req),
    'vault:updateKey': async (req) => {
      const res = updateOrDeleteVaultKey(globalRegistry.vault.vaultDb, globalRegistry.vault.keysRepo, 'update', req, globalRegistry.vault.enclave);
      const nextRawKey = typeof req.plaintextKey === 'string' ? req.plaintextKey.trim() : '';
      if (nextRawKey) globalRegistry.vault.dlpFirewall.registerSecret(req.id, nextRawKey);
      return { updated: Boolean(res.updated), id: res.id, status: res.status! };
    },
    'vault:deleteKey': async (req) => {
      const res = updateOrDeleteVaultKey(globalRegistry.vault.vaultDb, globalRegistry.vault.keysRepo, 'delete', req);
      return { deleted: Boolean(res.deleted), id: res.id };
    },
    'vault:discoverModels': async (req) => discoverModelsForStoredKey(req.apiKeyId, getRuntime().enclave, getRuntime().keysRepo),
    'vault:listAvailableModels': async () => {
      const rt = getRuntime();
      const settings = rt.workspaceService.getSettings();
      const models = await listAvailableModels(rt.keysRepo, settings.localRuntimeUrls.ollama, settings);
      const resolved = resolveConfiguredDefaultModel({ settings, keysRepo: rt.keysRepo });
      const match = models.find((m) => m.provider === resolved.provider && m.modelId === resolved.modelId) ?? models[0];
      return { models, defaultProvider: match?.provider ?? resolved.provider, defaultModelId: match?.modelId ?? resolved.modelId };
    },
    'vault:listKeyModels': async (req) => listKeyModels(getRuntime().keysRepo, req.apiKeyId),
    'vault:setModelPreferences': async (req) => {
      let updated = false;
      if (req.modelRecordId) {
        updated = getRuntime().keysRepo.setModelPreferences(req.modelRecordId, {
          ...(req.isVisible !== undefined ? { isVisible: req.isVisible } : {}),
          ...(req.defaultThinkingLevel !== undefined ? { defaultThinkingLevel: req.defaultThinkingLevel } : {}),
        }) || updated;
      }
      if (req.provider && req.modelId && req.defaultThinkingLevel) {
        globalRegistry.settings.updateGlobalSettings({ modelThinkingDefaults: { [`${req.provider}::${req.modelId}`]: req.defaultThinkingLevel } });
        updated = true;
      }
      return { updated };
    },
    'vault:bulkSetModelVisibility': async (req) => {
      const repo = getRuntime().keysRepo;
      if (req.visibleIds) return { updatedCount: repo.bulkSetModelVisibility(req.apiKeyId, req.visibleIds) };
      if (req.mode === 'free') {
        const freeIds = repo.listDiscoveredModelsByKey(req.apiKeyId)
          .filter((m) => m.modelId.includes(':free') || (m.inputCostPer1mUsd === 0 && m.outputCostPer1mUsd === 0))
          .map((m) => m.id);
        return { updatedCount: repo.bulkSetModelVisibility(req.apiKeyId, freeIds) };
      }
      return { updatedCount: repo.bulkSetModelVisibility(req.apiKeyId, req.mode ?? 'all') };
    },
  };
}
