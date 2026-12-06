/**
 * @fileoverview Shared TypeScript contracts for Matrix Two-Tier Plugin System (`#2`).
 */
import type { PermissionScope } from './api.types.ts';

/** Plugin execution tier: `1` = Declarative Bundle, `2` = Sandboxed Executable. */
export type PluginTier = 1 | 2;
/** Installation scope of a plugin. */
export type PluginScope = 'global' | 'workspace';
/** Lifecycle status of an installed plugin. */
export type PluginStatus = 'ACTIVE' | 'PENDING_APPROVAL' | 'DISABLED' | 'TAMPERED' | 'ERROR';

export type PluginHookName =
  | 'beforeToolCall'
  | 'afterToolCall'
  | 'beforeTurn'
  | 'afterTurn'
  | 'onTaskUpdate'
  | 'onSwarmMessage'
  | 'onWorkspaceOpen';

export interface PluginRoleContribution {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  defaultModelId?: string;
}

export interface PluginCommandContribution {
  name: string;
  description: string;
  promptTemplate: string;
}

export interface PluginThemeContribution {
  id: string;
  name: string;
  cssPath: string;
}

export interface PluginUiPanelContribution {
  id: string;
  title: string;
  htmlPath: string;
  slot: 'sidebar' | 'inspector' | 'modal';
}

export interface PluginToolContribution {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface PluginProviderContribution {
  id: string;
  name: string;
  models: string[];
}

export interface PluginContributes {
  skills?: string[];
  rules?: string[];
  mcpServers?: Record<string, Record<string, unknown>>;
  roles?: PluginRoleContribution[];
  commands?: PluginCommandContribution[];
  automations?: string[];
  themes?: PluginThemeContribution[];
  uiPanels?: PluginUiPanelContribution[];
  tools?: PluginToolContribution[];
  hooks?: PluginHookName[];
  providers?: PluginProviderContribution[];
}

/** Parsed and validated `matrix-plugin.json` manifest. */
export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  tier: PluginTier;
  permissions: PermissionScope[];
  entry?: string;
  contributes: PluginContributes;
}

/** Persisted registry record for an installed Matrix plugin. */
export interface InstalledPluginRecord {
  key: string;
  id: string;
  scope: PluginScope;
  workspaceDir: string | null;
  installDir: string;
  installSource: string;
  name: string;
  version: string;
  description: string;
  tier: PluginTier;
  requestedPermissions: PermissionScope[];
  approvedPermissions: PermissionScope[];
  pinnedDigest: string;
  currentDigest: string;
  enabled: boolean;
  status: PluginStatus;
  errorMessage: string | null;
  manifest: PluginManifest;
  installedAt: string;
  updatedAt: string;
}
