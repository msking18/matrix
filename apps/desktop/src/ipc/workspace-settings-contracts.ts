/**
 * @fileoverview Typed IPC contracts for Workspace Settings (permissions, folders,
 * active rules/skills/MCPs) and inline tool-execution approval resolution.
 */
import type { WorkspaceSettings, WorkspaceSettingsPatch } from '../server/workspace/workspace-settings-store.ts';

export type { WorkspaceSettings, WorkspaceSettingsPatch };

/** Snapshot returned by `workspace:getSettings`, `workspace:updateSettings`, and `workspace:resetSettings`. */
export interface WorkspaceSettingsSnapshot {
  workspaceDir: string;
  settingsPath: string;
  settings: WorkspaceSettings;
  availableSubdirs: string[];
}

/** Input payload for resolving an interactive tool approval prompt (`orchestrator:resolveToolApproval`). */
export interface ResolveToolApprovalInput {
  approvalId: string;
  approved: boolean;
  action?: 'approve' | 'deny' | 'wait' | 'proceed' | 'fork_worktree' | 'compact' | 'full' | 'answer' | 'skip';
  alwaysAllow?: boolean;
  workingDir?: string;
  reason?: string;
  answer?: string;
  selectedOptions?: string[];
}

/** Result returned after resolving an interactive tool approval prompt. */
export interface ResolveToolApprovalResult {
  resolved: boolean;
  approvalId: string;
  approved: boolean;
  alwaysAllow?: boolean;
  workingDir?: string;
}

/** IPC channel definitions for per-workspace settings and inline tool approvals. */
export interface WorkspaceSettingsIpcChannelMap {
  'workspace:getSettings': { req: undefined; res: WorkspaceSettingsSnapshot };
  'workspace:updateSettings': { req: WorkspaceSettingsPatch; res: WorkspaceSettingsSnapshot };
  'workspace:resetSettings': { req: undefined; res: WorkspaceSettingsSnapshot };
  'orchestrator:resolveToolApproval': { req: ResolveToolApprovalInput; res: ResolveToolApprovalResult };
}
