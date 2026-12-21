/**
 * @fileoverview Workspace context discovery, per-project Matrix settings overrides,
 * scalable file search, stack detection, workspace switching, and Feature epic creation.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { detectVcsAdapter } from '../../../../../packages/vcs-provenance/src/index.ts';
import {
  applySettingsPatch, cloneMatrixSettings, DEFAULT_MATRIX_SETTINGS,
  type AgentRoleRouting, type MatrixSettings, type MatrixSettingsPatch, type OrchestrationSettings, type RoleModelConfig,
} from '../registry/global-settings-store.ts';
import { detectDirectoryStack, fuzzySearchWorkspaceFiles, scanWorkspaceFiles } from './workspace-fs-helpers.ts';
import { fuzzySearchWorkspaceFolders, scanWorkspaceFolders } from './folder-search.helper.ts';
import type { WorkspaceSettings } from './workspace-settings-store.ts';
import { ensureMatrixGitExcluded } from './workspace-scratch.helper.ts';

export type { AgentRoleRouting, MatrixSettings, MatrixSettingsPatch, OrchestrationSettings, RoleModelConfig };
export { detectDirectoryStack };

/** Active workspace snapshot returned to the desktop UI control plane. */
export interface WorkspaceContextPayload {
  workspaceDir: string; workspaceName: string; vcsKind: string; recentWorkspaces: string[];
  workspaceFiles: string[]; workspaceFolders?: string[]; settings: MatrixSettings; detectedStack?: string[];
}

const MAX_RECENT = 12, MAX_CONTEXT_FILES = 120;
const samePath = (a: string, b: string): boolean => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

function dedupePaths(dirs: unknown[]): string[] {
  const out: string[] = [];
  for (const item of dirs) {
    if (typeof item !== 'string' || !item.trim()) continue;
    const res = resolve(item);
    if (!out.some((d) => samePath(d, res))) out.push(res);
    if (out.length >= MAX_RECENT) break;
  }
  return out;
}

/** Manages active workspace context, global+project settings inheritance, file search, and Feature epics. */
export class WorkspaceService {
  private activeWorkspaceDir: string;
  private recentWorkspaces: string[] = [];
  private projectOverrides: MatrixSettingsPatch = {};
  private getGlobalSettingsFn: () => MatrixSettings;
  private getWorkspaceSettingsFn?: () => WorkspaceSettings | null;
  private lastIdMs = 0;
  private contextCache: { dir: string; expiresAt: number; payload: WorkspaceContextPayload } | null = null;

  constructor(initialWorkspaceDir: string | null, getGlobalSettings?: () => MatrixSettings, getWorkspaceSettings?: () => WorkspaceSettings | null) {
    this.activeWorkspaceDir = initialWorkspaceDir?.trim() ? resolve(initialWorkspaceDir) : '';
    this.getGlobalSettingsFn = getGlobalSettings ?? (() => cloneMatrixSettings(DEFAULT_MATRIX_SETTINGS));
    this.getWorkspaceSettingsFn = getWorkspaceSettings;
    this.loadState();
  }

  /** Binds the global settings provider (e.g. `GlobalRegistryService.settings`). */
  setGlobalSettingsProvider(fn: () => MatrixSettings): void { this.getGlobalSettingsFn = fn; }

  /** Returns active workspace metadata, detected VCS kind, source files, stack, and effective settings. */
  async getContext(): Promise<WorkspaceContextPayload> {
    if (!this.activeWorkspaceDir) {
      return { workspaceDir: '', workspaceName: '', vcsKind: 'none', recentWorkspaces: [...this.recentWorkspaces], workspaceFiles: [], workspaceFolders: [], settings: this.getSettings(), detectedStack: [] };
    }
    const now = Date.now();
    if (this.contextCache && samePath(this.contextCache.dir, this.activeWorkspaceDir) && now < this.contextCache.expiresAt) {
      return { ...this.contextCache.payload, settings: this.getSettings(), recentWorkspaces: [...this.recentWorkspaces] };
    }
    let vcsKind = 'directory-fallback';
    try { vcsKind = (await detectVcsAdapter(this.activeWorkspaceDir)).kind; } catch { vcsKind = 'directory-fallback'; }
    const folderCfg = this.getWorkspaceSettingsFn?.()?.folders;
    const payload: WorkspaceContextPayload = {
      workspaceDir: this.activeWorkspaceDir, workspaceName: basename(this.activeWorkspaceDir) || this.activeWorkspaceDir,
      vcsKind, recentWorkspaces: [...this.recentWorkspaces], workspaceFiles: scanWorkspaceFiles(this.activeWorkspaceDir, MAX_CONTEXT_FILES, folderCfg),
      workspaceFolders: scanWorkspaceFolders(this.activeWorkspaceDir, MAX_CONTEXT_FILES, folderCfg),
      settings: this.getSettings(), detectedStack: detectDirectoryStack(this.activeWorkspaceDir),
    };
    this.contextCache = { dir: this.activeWorkspaceDir, expiresAt: now + 30_000, payload };
    return payload;
  }

  /** Returns the effective merged Matrix settings (`DEFAULTS -> Global -> Project Overrides`). */
  getSettings(): MatrixSettings {
    return applySettingsPatch(this.getGlobalSettingsFn(), this.projectOverrides as Record<string, unknown>, false);
  }

  /** Returns the raw sparse per-project overrides persisted for the active workspace. */
  getProjectOverrides(): MatrixSettingsPatch { return JSON.parse(JSON.stringify(this.projectOverrides)) as MatrixSettingsPatch; }

  /** Deep-merges partial settings as project overrides, validates bounds, persists, and returns effective settings. */
  updateSettings(partial: MatrixSettingsPatch): MatrixSettings {
    if (!this.activeWorkspaceDir) throw new Error('No active project workspace is open');
    applySettingsPatch(this.getSettings(), partial as Record<string, unknown>, true);
    this.projectOverrides = {
      ...this.projectOverrides,
      ...partial,
      ...(partial.defaultRoles ? { defaultRoles: { ...(this.projectOverrides.defaultRoles || {}), ...partial.defaultRoles } } : {}),
      ...(partial.localRuntimeUrls ? { localRuntimeUrls: { ...(this.projectOverrides.localRuntimeUrls || {}), ...partial.localRuntimeUrls } } : {}),
      ...(partial.shortcuts ? { shortcuts: { ...(this.projectOverrides.shortcuts || {}), ...partial.shortcuts } } : {}),
      ...(partial.modelThinkingDefaults ? { modelThinkingDefaults: { ...(this.projectOverrides.modelThinkingDefaults || {}), ...partial.modelThinkingDefaults } } : {}),
      ...(partial.modelContextCaps ? { modelContextCaps: { ...(this.projectOverrides.modelContextCaps || {}), ...partial.modelContextCaps } } : {}),
      ...(partial.orchestration ? {
        orchestration: {
          ...(this.projectOverrides.orchestration || {}),
          ...partial.orchestration,
          ...(partial.orchestration.orchestrator ? { orchestrator: { ...(this.projectOverrides.orchestration?.orchestrator || {}), ...partial.orchestration.orchestrator } } : {}),
          ...(partial.orchestration.subAgent ? { subAgent: { ...(this.projectOverrides.orchestration?.subAgent || {}), ...partial.orchestration.subAgent } } : {}),
          ...(partial.orchestration.roleOverrides ? { roleOverrides: { ...(this.projectOverrides.orchestration?.roleOverrides || {}), ...partial.orchestration.roleOverrides } } : {}),
        },
      } : {}),
    };
    this.saveState();
    return this.getSettings();
  }

  /** Clears all per-project overrides so the workspace inherits global defaults cleanly. */
  resetProjectOverrides(): MatrixSettings {
    if (!this.activeWorkspaceDir) throw new Error('No active project workspace is open');
    this.projectOverrides = {};
    this.saveState();
    return this.getSettings();
  }

  /** Removes a directory from recent workspaces history if present. */
  removeRecentWorkspace(dir: string): void {
    const resolved = resolve(dir);
    this.recentWorkspaces = this.recentWorkspaces.filter((d) => !samePath(d, resolved));
    this.saveState();
  }

  /** Fuzzy-searches workspace source files (and optionally folders) for chat `@` mentions. */
  searchFiles(query?: string, limit?: number, includeFolders?: false): string[];
  searchFiles(query: string | undefined, limit: number | undefined, includeFolders: true): { files: string[]; folders: string[] };
  searchFiles(query?: string, limit?: number, includeFolders?: boolean): string[] | { files: string[]; folders: string[] };
  searchFiles(query?: string, limit = 40, includeFolders?: boolean): string[] | { files: string[]; folders: string[] } {
    if (!this.activeWorkspaceDir) return includeFolders ? { files: [], folders: [] } : [];
    const folderCfg = this.getWorkspaceSettingsFn?.()?.folders;
    const files = fuzzySearchWorkspaceFiles(this.activeWorkspaceDir, query, limit, 1200, folderCfg);
    if (!includeFolders) return files;
    return { files, folders: fuzzySearchWorkspaceFolders(this.activeWorkspaceDir, query ?? '', limit, 1200, folderCfg) };
  }

  /** Validates and switches the active workspace directory, updates recent history, and saves state. */
  async switchWorkspace(nextDir: string): Promise<WorkspaceContextPayload> {
    if (typeof nextDir !== 'string' || !nextDir.trim()) throw new Error('Workspace directory path must be non-empty');
    const resolved = resolve(nextDir);
    if (!existsSync(resolved) || !statSync(resolved).isDirectory()) throw new Error(`Workspace directory does not exist: ${resolved}`);
    this.activeWorkspaceDir = resolved;
    ensureMatrixGitExcluded(resolved);
    this.contextCache = null;
    this.recentWorkspaces = dedupePaths([resolved, ...this.recentWorkspaces]);
    this.saveState();
    return this.getContext();
  }

  private loadState(): void {
    this.projectOverrides = {};
    if (!this.activeWorkspaceDir) { this.recentWorkspaces = []; return; }
    this.recentWorkspaces = [this.activeWorkspaceDir];
    const filePath = join(this.activeWorkspaceDir, '.matrix', 'settings.json');
    if (!existsSync(filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { recentWorkspaces?: unknown; projectOverrides?: unknown; settings?: unknown };
      if (!parsed || typeof parsed !== 'object') return;
      if (Array.isArray(parsed.recentWorkspaces)) this.recentWorkspaces = dedupePaths([this.activeWorkspaceDir, ...parsed.recentWorkspaces]);
      const rawOv = (parsed.projectOverrides && typeof parsed.projectOverrides === 'object') ? parsed.projectOverrides : (parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : null);
      if (rawOv) this.projectOverrides = rawOv as MatrixSettingsPatch;
    } catch { /* corrupt JSON falls back to defaults */ }
  }

  private saveState(): void {
    if (!this.activeWorkspaceDir) return;
    const dir = join(this.activeWorkspaceDir, '.matrix');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ recentWorkspaces: this.recentWorkspaces, projectOverrides: this.projectOverrides }, null, 2), 'utf8');
  }
}
