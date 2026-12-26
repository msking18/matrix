/**
 * @fileoverview Typed IPC channel contracts for Global+Project Settings, Archive/Delete
 * lifecycle (Conversations, Features, Quick Chat, Workspaces), File Search, Stack Detection,
 * and Context Compaction.
 */
import type {
  ArchivedDagItems, NodeArchiveResult, NodeDeleteResult,
} from '../../../../packages/storage/src/index.ts';
import type { ModelPricing } from '../../../../packages/metering/src/index.ts';
import type { ProviderId } from '../../../../packages/shared-types/src/index.ts';
import type { MatrixSettings, MatrixSettingsPatch, OrchestrationSettings, RoleModelConfig } from '../server/registry/global-settings-store.ts';
import type { CrossProjectCheckpointCleanupResult } from '../server/workspace/checkpoint-cleanup.helper.ts';
import type { WorkspaceTreeResult } from '../server/workspace/workspace-tree.helper.ts';
import type { ConversationExportFormat, ConversationExportResult } from '../server/project/conversation-export.helper.ts';

export type { ConversationExportFormat, ConversationExportResult, CrossProjectCheckpointCleanupResult, MatrixSettings, MatrixSettingsPatch, OrchestrationSettings, RoleModelConfig, WorkspaceTreeResult };

/** Live host sandbox capabilities and effective containment tier surfaced in Settings. */
export interface SandboxStatusSnapshot {
  platform: string;
  effectiveTier: string;
  hasDocker: boolean;
  hasPodman: boolean;
  hasBwrap: boolean;
  bwrapUserNsOk: boolean;
  hasSandboxExec: boolean;
  hasWslBwrap: boolean;
}

/** Snapshot of global defaults, sparse project overrides, and resolved effective settings. */
export interface EffectiveSettingsPayload {
  global: MatrixSettings;
  projectOverrides: MatrixSettingsPatch;
  effective: MatrixSettings;
  sandboxStatus?: SandboxStatusSnapshot;
}

/** Result returned after compacting a conversation node transcript into a handoff packet. */
export interface CompactNodeResult {
  nodeId: string;
  handoffMarkdown: string;
  compactedTurns: number;
}

/** Extended IPC channel definitions for Settings, Archive/Remove, Search, and Compaction. */
export interface SettingsArchiveIpcChannelMap {
  'settings:getEffective': { req: undefined; res: EffectiveSettingsPayload };
  'settings:updateGlobal': { req: MatrixSettingsPatch; res: EffectiveSettingsPayload };
  'settings:updateProjectOverrides': { req: MatrixSettingsPatch; res: EffectiveSettingsPayload };
  'settings:resetProjectOverrides': { req: undefined; res: EffectiveSettingsPayload };
  'quickChat:delete': { req: { conversationId: string }; res: { conversationId: string; deleted: boolean } };
  // DEV_COMPAT(MX-141): remove legacy impromptu:delete channel before v1.0.0 release
  'impromptu:delete': { req: { conversationId: string }; res: { conversationId: string; deleted: boolean } };
  'workspace:remove': {
    req: { workspaceDir: string; deleteWorktrees?: boolean };
    res: { workspaceDir: string; removed: boolean; removedWorktrees: number };
  };
  'conversation:setArchived': {
    req: { nodeId: string; archived: boolean; cascade?: boolean };
    res: NodeArchiveResult;
  };
  'conversation:deleteNode': {
    req: { nodeId: string; cascade?: boolean };
    res: NodeDeleteResult;
  };
  'conversation:listArchived': { req: undefined; res: ArchivedDagItems };
  'conversation:compactNode': { req: { nodeId: string; focus?: string }; res: CompactNodeResult };
  'conversation:export': {
    req: {
      mode: 'project' | 'quick_chat' | 'impromptu'; // DEV_COMPAT(MX-141): drop 'impromptu' before v1.0.0
      format: ConversationExportFormat;
      nodeId?: string;
      conversationId?: string;
      slug?: string;
      category?: string;
      difficulty?: 'easy' | 'medium' | 'hard';
      verifyCommand?: string;
    };
    res: ConversationExportResult;
  };
  'workspace:searchFiles': {
    req: { query?: string; limit?: number; includeFolders?: boolean } | undefined;
    res: { files: string[]; folders?: string[] };
  };
  'workspace:listTree': {
    req: { dirPath?: string; showHidden?: boolean; compact?: boolean; conversationId?: string } | undefined;
    res: WorkspaceTreeResult;
  };
  'workspace:detectStack': { req: { dirPath?: string } | undefined; res: { dirPath: string; tags: string[] } };
  'finops:updateModelPricing': {
    req: { provider: ProviderId; modelId: string; pricing: Partial<ModelPricing> | null; recalculateExisting?: boolean };
    res: { updatedCount: number; effectivePricing: ModelPricing; settings: EffectiveSettingsPayload };
  };
  'checkpoints:cleanup': {
    req: { scope?: 'active' | 'all' } | undefined;
    res: CrossProjectCheckpointCleanupResult;
  };
}
