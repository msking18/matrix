/**
 * @fileoverview Per-workspace settings store persisted to `<workspaceDir>/.matrix/workspace-settings.json`
 * managing tool permissions, included/excluded/external folders, and active rules/skills/MCPs.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isProtectedPathOrCommand } from '../../../../../packages/security-vault/src/index.ts';

/** Per-capability execution policy. */
export type PermissionMode = 'allow' | 'ask' | 'deny';
/** Quick permission preset identifier. */
export type WorkspacePermissionPreset = 'read-only' | 'supervised' | 'autonomous' | 'custom';

/** Granular workspace agent permissions across file, shell, code, and sub-agent tools. */
export interface WorkspacePermissions {
  fileRead: PermissionMode; fileWrite: PermissionMode; terminalExec: PermissionMode; codeExec: PermissionMode; subAgentSpawn: PermissionMode;
}

/** Included/excluded subdirectories and external folders scoped into the project. */
export interface WorkspaceFolderConfig {
  includedSubdirs: string[]; excludedSubdirs: string[]; externalFolders: string[];
}

/** Complete per-workspace governance settings stored in `.matrix/workspace-settings.json`. */
export interface WorkspaceSettings {
  version: 1;
  preset: WorkspacePermissionPreset;
  permissions: WorkspacePermissions;
  folders: WorkspaceFolderConfig;
  disabledRules: string[];
  disabledSkills: string[];
  disabledMcpServers: string[];
  disabledMcpTools: string[];
  trustedWorkspaceMcpServers?: string[];
  confidenceGateOverride?: { enabled?: boolean; thresholdPct?: number } | null;
  updatedAt: string;
}

/** Partial patch accepted by `workspace:updateSettings`. */
export interface WorkspaceSettingsPatch {
  preset?: WorkspacePermissionPreset;
  permissions?: Partial<WorkspacePermissions>;
  folders?: Partial<WorkspaceFolderConfig>;
  disabledRules?: string[];
  disabledSkills?: string[];
  disabledMcpServers?: string[];
  disabledMcpTools?: string[];
  trustedWorkspaceMcpServers?: string[];
  confidenceGateOverride?: { enabled?: boolean; thresholdPct?: number } | null;
}

export const WORKSPACE_PERMISSION_PRESETS: Record<Exclude<WorkspacePermissionPreset, 'custom'>, WorkspacePermissions> = {
  'read-only': { fileRead: 'allow', fileWrite: 'deny', terminalExec: 'deny', codeExec: 'deny', subAgentSpawn: 'ask' },
  supervised: { fileRead: 'allow', fileWrite: 'ask', terminalExec: 'ask', codeExec: 'ask', subAgentSpawn: 'allow' },
  autonomous: { fileRead: 'allow', fileWrite: 'allow', terminalExec: 'allow', codeExec: 'allow', subAgentSpawn: 'allow' },
};

export const DEFAULT_WORKSPACE_SETTINGS: WorkspaceSettings = {
  version: 1,
  preset: 'supervised',
  permissions: { ...WORKSPACE_PERMISSION_PRESETS.supervised },
  folders: { includedSubdirs: [], excludedSubdirs: [], externalFolders: [] },
  disabledRules: [],
  disabledSkills: [],
  disabledMcpServers: [],
  disabledMcpTools: [],
  trustedWorkspaceMcpServers: [],
  confidenceGateOverride: null,
  updatedAt: '',
};

const PERM_KEYS = ['fileRead', 'fileWrite', 'terminalExec', 'codeExec', 'subAgentSpawn'] as const;
const isMode = (v: unknown): v is PermissionMode => v === 'allow' || v === 'ask' || v === 'deny';
const normRel = (s: string): string => s.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
const uniqueStrs = (arr: unknown): string[] => Array.isArray(arr) ? Array.from(new Set(arr.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean))) : [];

export const makeRuleKey = (scope: string, sourceName: string): string => `${scope}:${sourceName}`;
export const makeSkillKey = (source: string, name: string): string => `${source}:${name}`;
export const makeMcpToolKey = (serverId: string, toolName: string): string => `${serverId}::${toolName}`;

function inferPreset(p: WorkspacePermissions): WorkspacePermissionPreset {
  for (const [name, tpl] of Object.entries(WORKSPACE_PERMISSION_PRESETS) as Array<[Exclude<WorkspacePermissionPreset, 'custom'>, WorkspacePermissions]>) {
    if (PERM_KEYS.every((k) => p[k] === tpl[k])) return name;
  }
  return 'custom';
}

function validateExternalFolders(raw: unknown, strict: boolean): string[] {
  const out: string[] = [];
  for (const item of uniqueStrs(raw)) {
    const abs = resolve(item);
    if (isProtectedPathOrCommand(abs).blocked) { if (strict) throw new Error(`Protected path cannot be added: ${item}`); continue; }
    if (strict && (!existsSync(abs) || !statSync(abs).isDirectory())) throw new Error(`External folder does not exist: ${item}`);
    if (!out.some((x) => (process.platform === 'win32' ? x.toLowerCase() === abs.toLowerCase() : x === abs))) out.push(abs);
  }
  return out;
}

function applyWorkspacePatch(base: WorkspaceSettings, patch: WorkspaceSettingsPatch, strict: boolean): WorkspaceSettings {
  const next: WorkspaceSettings = {
    version: 1,
    preset: base.preset,
    permissions: { ...base.permissions },
    folders: { includedSubdirs: [...base.folders.includedSubdirs], excludedSubdirs: [...base.folders.excludedSubdirs], externalFolders: [...base.folders.externalFolders] },
    disabledRules: [...base.disabledRules],
    disabledSkills: [...base.disabledSkills],
    disabledMcpServers: [...base.disabledMcpServers],
    disabledMcpTools: [...(base.disabledMcpTools ?? [])],
    trustedWorkspaceMcpServers: [...(base.trustedWorkspaceMcpServers ?? [])],
    confidenceGateOverride: base.confidenceGateOverride ? { ...base.confidenceGateOverride } : null,
    updatedAt: base.updatedAt || new Date().toISOString(),
  };
  if (patch.preset && patch.preset !== 'custom' && WORKSPACE_PERMISSION_PRESETS[patch.preset]) {
    next.permissions = { ...WORKSPACE_PERMISSION_PRESETS[patch.preset] };
  }
  if (patch.permissions && typeof patch.permissions === 'object') {
    for (const k of PERM_KEYS) if (isMode(patch.permissions[k])) next.permissions[k] = patch.permissions[k]!;
  }
  next.preset = inferPreset(next.permissions);
  if (patch.folders && typeof patch.folders === 'object') {
    if (patch.folders.includedSubdirs !== undefined) next.folders.includedSubdirs = uniqueStrs(patch.folders.includedSubdirs.map(normRel));
    if (patch.folders.excludedSubdirs !== undefined) next.folders.excludedSubdirs = uniqueStrs(patch.folders.excludedSubdirs.map(normRel));
    if (patch.folders.externalFolders !== undefined) next.folders.externalFolders = validateExternalFolders(patch.folders.externalFolders, strict);
  }
  if (patch.disabledRules !== undefined) next.disabledRules = uniqueStrs(patch.disabledRules);
  if (patch.disabledSkills !== undefined) next.disabledSkills = uniqueStrs(patch.disabledSkills);
  if (patch.disabledMcpServers !== undefined) next.disabledMcpServers = uniqueStrs(patch.disabledMcpServers);
  if (patch.disabledMcpTools !== undefined) next.disabledMcpTools = uniqueStrs(patch.disabledMcpTools);
  if (patch.trustedWorkspaceMcpServers !== undefined) next.trustedWorkspaceMcpServers = uniqueStrs(patch.trustedWorkspaceMcpServers);
  if (patch.confidenceGateOverride !== undefined) {
    if (patch.confidenceGateOverride === null) next.confidenceGateOverride = null;
    else if (typeof patch.confidenceGateOverride === 'object') {
      const ov: { enabled?: boolean; thresholdPct?: number } = {};
      if (typeof patch.confidenceGateOverride.enabled === 'boolean') ov.enabled = patch.confidenceGateOverride.enabled;
      if (typeof patch.confidenceGateOverride.thresholdPct === 'number' && Number.isFinite(patch.confidenceGateOverride.thresholdPct)) {
        ov.thresholdPct = Math.max(50, Math.min(100, Math.round(patch.confidenceGateOverride.thresholdPct)));
      }
      next.confidenceGateOverride = Object.keys(ov).length ? ov : null;
    }
  }
  return next;
}

/** Manages `<workspaceDir>/.matrix/workspace-settings.json` persistence. */
export class WorkspaceSettingsStore {
  private workspaceDir = '';
  private cached: WorkspaceSettings = applyWorkspacePatch(DEFAULT_WORKSPACE_SETTINGS, {}, false);

  constructor(workspaceDir?: string | null) {
    if (workspaceDir?.trim()) this.setWorkspaceDir(workspaceDir);
  }

  getSettingsPath(): string {
    return this.workspaceDir ? join(this.workspaceDir, '.matrix', 'workspace-settings.json') : '';
  }

  setWorkspaceDir(dir: string): void {
    this.workspaceDir = dir?.trim() ? resolve(dir) : '';
    this.cached = applyWorkspacePatch(DEFAULT_WORKSPACE_SETTINGS, {}, false);
    if (!this.workspaceDir) return;
    const p = this.getSettingsPath();
    if (!existsSync(p)) return;
    try {
      const raw = JSON.parse(readFileSync(p, 'utf8')) as WorkspaceSettingsPatch;
      this.cached = applyWorkspacePatch(DEFAULT_WORKSPACE_SETTINGS, raw, false);
    } catch { /* fallback to defaults on corrupt JSON */ }
  }

  getSettings(): WorkspaceSettings {
    return JSON.parse(JSON.stringify(this.cached)) as WorkspaceSettings;
  }

  updateSettings(patch: WorkspaceSettingsPatch): WorkspaceSettings {
    if (!this.workspaceDir) throw new Error('No active project workspace is open');
    this.cached = applyWorkspacePatch(this.cached, patch, true);
    this.cached.updatedAt = new Date().toISOString();
    this.persist();
    return this.getSettings();
  }

  resetSettings(): WorkspaceSettings {
    if (!this.workspaceDir) throw new Error('No active project workspace is open');
    this.cached = { ...applyWorkspacePatch(DEFAULT_WORKSPACE_SETTINGS, {}, false), updatedAt: new Date().toISOString() };
    this.persist();
    return this.getSettings();
  }

  private persist(): void {
    const dir = join(this.workspaceDir, '.matrix');
    mkdirSync(dir, { recursive: true });
    writeFileSync(this.getSettingsPath(), JSON.stringify(this.cached, null, 2), 'utf8');
  }
}
