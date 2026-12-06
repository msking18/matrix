/**
 * @fileoverview IPC channel contracts for Matrix Two-Tier Plugin management (`#2`).
 */
import type {
  InstalledPluginRecord,
  PermissionScope,
  PluginScope,
  PluginUiPanelContribution,
} from '../../../../packages/shared-types/src/index.ts';
import type { ExternalPluginCandidate, LegacyPluginImportItem } from '../server/plugins/plugin-legacy-import.helper.ts';

export interface PluginPanelView extends PluginUiPanelContribution {
  pluginId: string;
  pluginKey: string;
  panelUrl: string;
}

export interface PluginsIpcChannelMap {
  'plugins:list': { req: { workspaceId?: string } | undefined; res: { plugins: InstalledPluginRecord[] } };
  'plugins:install': {
    req: { source: string; scope?: PluginScope; workspaceId?: string; symlink?: boolean; autoApprove?: boolean };
    res: { plugin: InstalledPluginRecord };
  };
  'plugins:approveEnable': {
    req: { pluginKey: string; approvedPermissions?: PermissionScope[]; workspaceId?: string };
    res: { plugin: InstalledPluginRecord };
  };
  'plugins:disable': { req: { pluginKey: string; workspaceId?: string }; res: { plugin: InstalledPluginRecord } };
  'plugins:uninstall': { req: { pluginKey: string; workspaceId?: string }; res: { removed: boolean } };
  'plugins:importLegacy': { req: { candidateIds?: string[]; importMcp?: boolean } | undefined; res: { imported: LegacyPluginImportItem[]; mcpImportedCount?: number } };
  'plugins:scanExternal': { req: undefined; res: { candidates: ExternalPluginCandidate[] } };
  'plugins:listPanels': { req: { workspaceId?: string } | undefined; res: { panels: PluginPanelView[] } };
}
