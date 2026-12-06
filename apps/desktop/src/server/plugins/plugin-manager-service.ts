/**
 * @fileoverview Matrix Two-Tier Plugin Manager: discovery, SHA-256 tamper detection,
 * permission approval gate, lifecycle management, and deterministic Tier 1 aggregation.
 */
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type {
  InstalledPluginRecord,
  PermissionScope,
  PluginCommandContribution,
  PluginRoleContribution,
  PluginScope,
  PluginThemeContribution,
  PluginUiPanelContribution,
} from '../../../../../packages/shared-types/src/index.ts';
import { makePluginKey, type PluginsStore, type StoredPluginState } from '../registry/plugins-store.ts';
import { installPluginFromSource } from './plugin-installer.helper.ts';
import { importLegacyAntigravityPlugins, scanExternalHarnessPlugins } from './plugin-legacy-import.helper.ts';
import { loadPluginManifestWithDigest, resolveContainedPluginPath } from './plugin-manifest.helper.ts';

export interface Tier1ContributionsSnapshot {
  skills: Array<{ pluginId: string; path: string }>;
  rules: Array<{ pluginId: string; sourceName: string; path: string }>;
  mcpServers: Array<{ pluginId: string; serverId: string; config: Record<string, unknown> }>;
  roles: Array<PluginRoleContribution & { pluginId: string }>;
  commands: Array<PluginCommandContribution & { pluginId: string }>;
  themes: Array<PluginThemeContribution & { pluginId: string; resolvedCssPath: string }>;
  uiPanels: Array<PluginUiPanelContribution & { pluginId: string; resolvedHtmlPath: string }>;
}

/** Manages global (`~/.matrix/plugins`) and workspace (`<ws>/.matrix/plugins`) plugins. */
export class PluginManagerService {
  private readonly store: PluginsStore;
  private readonly homeDir: string;
  private readonly globalPluginsDir: string;

  constructor(opts: { pluginsStore: PluginsStore; homeDir?: string; globalPluginsDir?: string }) {
    this.store = opts.pluginsStore;
    this.homeDir = opts.homeDir ?? homedir();
    this.globalPluginsDir = resolve(opts.globalPluginsDir ?? join(this.homeDir, '.matrix', 'plugins'));
  }

  getGlobalPluginsDir(): string { return this.globalPluginsDir; }

  private scanDir(dir: string, scope: PluginScope, workspaceDir: string | null, out: InstalledPluginRecord[]): void {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile()) continue;
      const pluginDir = join(dir, entry.name);
      if (!existsSync(join(pluginDir, 'matrix-plugin.json'))) continue;
      try {
        const { manifest, digest } = loadPluginManifestWithDigest(pluginDir);
        const key = makePluginKey(manifest.id, scope, workspaceDir);
        let stored: StoredPluginState | null = this.store.getByKey(key);
        if (!stored) {
          stored = this.store.upsert({
            id: manifest.id, scope, workspaceDir, installDir: pluginDir, installSource: `discovered:${pluginDir}`,
            version: manifest.version, tier: manifest.tier, pinnedDigest: digest,
            approvedPermissions: [], enabled: false, status: 'PENDING_APPROVAL', errorMessage: null,
          });
        }
        let status = stored.status;
        let enabled = stored.enabled;
        let errorMessage = stored.errorMessage;
        if (stored.enabled && digest !== stored.pinnedDigest) {
          status = 'TAMPERED';
          enabled = false;
          errorMessage = 'SHA-256 integrity mismatch; re-approval required.';
          this.store.setStatus(key, false, 'TAMPERED', errorMessage);
        }
        out.push({
          key, id: manifest.id, scope, workspaceDir, installDir: pluginDir, installSource: stored.installSource,
          name: manifest.name, version: manifest.version, description: manifest.description ?? '',
          tier: manifest.tier, requestedPermissions: manifest.permissions,
          approvedPermissions: stored.approvedPermissions, pinnedDigest: stored.pinnedDigest,
          currentDigest: digest, enabled, status, errorMessage, manifest,
          installedAt: stored.installedAt, updatedAt: stored.updatedAt,
        });
      } catch { /* ignore malformed plugin directory */ }
    }
  }

  /** Lists all discovered global and optional workspace plugins, sorted deterministically by ID. */
  listPlugins(workspaceDir?: string | null): InstalledPluginRecord[] {
    const out: InstalledPluginRecord[] = [];
    this.scanDir(this.globalPluginsDir, 'global', null, out);
    if (workspaceDir) this.scanDir(join(resolve(workspaceDir), '.matrix', 'plugins'), 'workspace', resolve(workspaceDir), out);
    return out.sort((a, b) => a.id.localeCompare(b.id) || a.scope.localeCompare(b.scope));
  }

  /** Installs a plugin from local path, symlink, archive, git URL, or registry. */
  async installPlugin(opts: {
    source: string; scope?: PluginScope; workspaceDir?: string | null; symlink?: boolean; autoApprove?: boolean;
  }): Promise<InstalledPluginRecord> {
    const scope: PluginScope = opts.scope === 'workspace' ? 'workspace' : 'global';
    const wsDir = scope === 'workspace' ? resolve(opts.workspaceDir || '') : null;
    if (scope === 'workspace' && !wsDir) throw new Error('workspaceDir is required for workspace plugin install');
    const targetRoot = scope === 'workspace' ? join(wsDir!, '.matrix', 'plugins') : this.globalPluginsDir;

    const staged = await installPluginFromSource({ source: opts.source, targetRoot, symlink: opts.symlink });
    const { manifest, digest } = loadPluginManifestWithDigest(staged.installDir);
    const approved = opts.autoApprove === true;
    this.store.upsert({
      id: manifest.id, scope, workspaceDir: wsDir, installDir: staged.installDir,
      installSource: staged.installSource, version: manifest.version, tier: manifest.tier,
      pinnedDigest: digest, approvedPermissions: approved ? manifest.permissions : [],
      enabled: approved, status: approved ? 'ACTIVE' : 'PENDING_APPROVAL', errorMessage: null,
    });
    return this.listPlugins(wsDir).find((p) => p.key === makePluginKey(manifest.id, scope, wsDir))!;
  }

  /** Approves requested permissions, pins current SHA-256 digest, and activates the plugin. */
  approveAndEnable(pluginKey: string, approvedPermissions?: PermissionScope[], workspaceDir?: string | null): InstalledPluginRecord {
    const rec = this.listPlugins(workspaceDir).find((p) => p.key === pluginKey || p.id === pluginKey);
    if (!rec) throw new Error(`Unknown plugin "${pluginKey}"`);
    const perms = approvedPermissions ?? rec.requestedPermissions;
    this.store.upsert({
      id: rec.id, scope: rec.scope, workspaceDir: rec.workspaceDir, installDir: rec.installDir,
      installSource: rec.installSource, version: rec.manifest.version, tier: rec.manifest.tier,
      pinnedDigest: rec.currentDigest, approvedPermissions: perms,
      enabled: true, status: 'ACTIVE', errorMessage: null,
    });
    return this.listPlugins(rec.workspaceDir).find((p) => p.key === rec.key)!;
  }

  /** Disables an installed plugin without uninstalling it. */
  disablePlugin(pluginKey: string, workspaceDir?: string | null): InstalledPluginRecord {
    const rec = this.listPlugins(workspaceDir).find((p) => p.key === pluginKey || p.id === pluginKey);
    if (!rec) throw new Error(`Unknown plugin "${pluginKey}"`);
    this.store.setStatus(rec.key, false, 'DISABLED', null);
    return this.listPlugins(rec.workspaceDir).find((p) => p.key === rec.key)!;
  }

  /** Uninstalls a plugin from disk and `plugins_registry`. */
  uninstallPlugin(pluginKey: string, workspaceDir?: string | null): { removed: boolean } {
    const rec = this.listPlugins(workspaceDir).find((p) => p.key === pluginKey || p.id === pluginKey);
    if (!rec) return { removed: false };
    rmSync(rec.installDir, { recursive: true, force: true });
    return { removed: this.store.deleteByKey(rec.key) };
  }

  /** Scans external agent harnesses (Antigravity, Claude Code, Codex, Cursor) for importable plugins. */
  scanExternalPlugins() {
    return scanExternalHarnessPlugins(this.homeDir);
  }

  /** Selective importer for external harness plugins (or all if `candidateIds` omitted). */
  importLegacyPlugins(candidateIds?: string[]) {
    return importLegacyAntigravityPlugins({ homeDir: this.homeDir, targetPluginsDir: this.globalPluginsDir, candidateIds });
  }

  /** Collects deterministic, sorted Tier 1 contributions from ACTIVE plugins only. */
  collectTier1Contributions(workspaceDir?: string | null): Tier1ContributionsSnapshot {
    const active = this.listPlugins(workspaceDir).filter((p) => p.enabled && p.status === 'ACTIVE');
    const out: Tier1ContributionsSnapshot = { skills: [], rules: [], mcpServers: [], roles: [], commands: [], themes: [], uiPanels: [] };
    for (const p of active) {
      const c = p.manifest.contributes;
      for (const s of c.skills ?? []) out.skills.push({ pluginId: p.id, path: resolveContainedPluginPath(p.installDir, s) });
      for (const r of c.rules ?? []) out.rules.push({ pluginId: p.id, sourceName: `${p.id}/${r}`, path: resolveContainedPluginPath(p.installDir, r) });
      for (const [serverId, cfg] of Object.entries(c.mcpServers ?? {})) out.mcpServers.push({ pluginId: p.id, serverId: `${p.id}:${serverId}`, config: cfg });
      for (const role of c.roles ?? []) out.roles.push({ ...role, pluginId: p.id });
      for (const cmd of c.commands ?? []) out.commands.push({ ...cmd, pluginId: p.id });
      for (const t of c.themes ?? []) out.themes.push({ ...t, pluginId: p.id, resolvedCssPath: resolveContainedPluginPath(p.installDir, t.cssPath) });
      for (const panel of c.uiPanels ?? []) out.uiPanels.push({ ...panel, pluginId: p.id, resolvedHtmlPath: resolveContainedPluginPath(p.installDir, panel.htmlPath) });
    }
    return out;
  }
}
