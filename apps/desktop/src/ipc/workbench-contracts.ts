/**
 * @fileoverview Extended workbench, workspace, conversation graph, automations,
 * turn-execution, sandbox, vault-lifecycle, and customizations IPC contracts (`apps/desktop`).
 */

import type { AgentRole, ApiKeyStatus, ConversationEdgeRecord, ConversationNodeRecord, DiscoveredModel, ProviderId, ThinkingLevel } from '../../../../packages/shared-types/src/index.ts';
import type { MatrixSettings, WorkspaceContextPayload } from '../server/workspace/workspace-service.ts';
import type { DispatchTurnInput, DispatchTurnResult, NodeTurnEntry, SandboxExecResult } from '../server/turns/turn-execution-service.ts';
import type { CustomizationsCatalogPayload, DeadEndView, McpServerCatalogItem, ScannedSkillItem } from '../server/customizations/customizations-scanner.ts';
import type { ConversationGroupRecord, ConversationNodeOverlay, ConversationPhase, GroupColor, OpenOrCreateProjectInput } from '../server/project/project-graph-service.ts';
import type { AutomationKind, AutomationRecord, CreateAutomationInput, InvokeAutomationResult } from '../server/project/automations-service.ts';
import type {
  AvailableModelOption, CreateDirInput, CreateDirResult, DualScopeMemoryResult, DualScopeMemorySearchInput,
  HarnessIpcChannelMap, ListDirInput, ListDirResult, McpProbeToolsResult, McpServerUpsertInput,
  PersistedTurnView, PickFolderInput, PickFolderResult, PromoteProjectInput, PromoteProjectResult,
  QuickChatConversationView, SaveLayoutInput, SkillReadResult, SkillUpsertInput, StartTurnInput, StartTurnResult,
  UpdateAutomationInput, WorkspaceRegistryItem,
} from './harness-contracts.ts';
import type { SettingsArchiveIpcChannelMap } from './settings-archive-contracts.ts';
import type { RulesSubagentIpcChannelMap } from './rules-subagent-contracts.ts';
import type { WorkspaceSettingsIpcChannelMap } from './workspace-settings-contracts.ts';
import type { PoolWorktreeIpcChannelMap } from './pool-worktree-contracts.ts';
import type { McpVaultIpcChannelMap } from './mcp-vault-contracts.ts';
import type { AgentTasksIpcChannelMap } from './agent-tasks-contracts.ts';
import type { SwarmIpcChannelMap } from './swarm-contracts.ts';
import type { ApiIpcChannelMap } from './api-contracts.ts';
import type { PluginsIpcChannelMap } from './plugins-contracts.ts';
import type { AutomationsV2IpcChannelMap } from './automations-v2-contracts.ts';
import type { NotificationsIpcChannelMap } from './notifications-contracts.ts';
import type { ExternalConversationSummary } from '../server/importers/importer-types.ts';
import type { McpImportCandidate, McpImportResult, SanitizedMcpImportCandidate } from '../server/customizations/mcp-import-wizard.helper.ts';
import type { McpHealthStatus, McpLogEntry, McpServerDiagnosticRecord } from '../server/customizations/mcp-diagnostics.helper.ts';

export type * from './harness-contracts.ts';
export type * from './settings-archive-contracts.ts';
export type * from './rules-subagent-contracts.ts';
export type * from './workspace-settings-contracts.ts';
export type * from './pool-worktree-contracts.ts';
export type * from './mcp-vault-contracts.ts';
export type * from './agent-tasks-contracts.ts';
export type * from './api-contracts.ts';
export type * from './plugins-contracts.ts';
export type * from './automations-v2-contracts.ts';
export type * from './notifications-contracts.ts';
export type {
  AutomationKind,
  AutomationRecord,
  ConversationGroupRecord,
  ConversationNodeOverlay,
  ConversationPhase,
  CreateAutomationInput,
  CustomizationsCatalogPayload,
  DeadEndView,
  DispatchTurnInput,
  DispatchTurnResult,
  ExternalConversationSummary,
  GroupColor,
  InvokeAutomationResult,
  MatrixSettings,
  McpServerCatalogItem,
  NodeTurnEntry,
  OpenOrCreateProjectInput,
  SandboxExecResult,
  ScannedSkillItem,
  WorkspaceContextPayload,
};

/** Request payload for updating a sealed API key's lifecycle status or budget caps. */
export interface UpdateApiKeyInput {
  id: string; label?: string; status?: ApiKeyStatus; dailyBudgetUsd?: number | null; monthlyBudgetUsd?: number | null;
  alertThresholdPct?: number; hardStopOnLimit?: boolean; isFreeTier?: boolean;
}

/** Sanitized discovered model entry returned to the Renderer (zero secrets). */
export type DiscoveredModelView = Pick<
  DiscoveredModel,
  'id' | 'provider' | 'modelId' | 'displayName' | 'contextWindow' | 'supportsTools' | 'supportsThinking' | 'supportsCaching' | 'isLoadedInVram'
>;

/** Full per-key discovered model view with visibility and default thinking preferences. */
export interface KeyModelEntryView extends DiscoveredModelView {
  apiKeyId: string; isVisible: boolean; defaultThinkingLevel: ThinkingLevel;
  inputCostPer1mUsd: number; outputCostPer1mUsd: number; isFree: boolean;
}

/** Extended IPC channel definitions merged into `DesktopIpcChannelMap`. */
export interface WorkbenchIpcChannelMap extends SettingsArchiveIpcChannelMap, HarnessIpcChannelMap, RulesSubagentIpcChannelMap, WorkspaceSettingsIpcChannelMap, PoolWorktreeIpcChannelMap, McpVaultIpcChannelMap, AgentTasksIpcChannelMap, SwarmIpcChannelMap, ApiIpcChannelMap, PluginsIpcChannelMap, AutomationsV2IpcChannelMap, NotificationsIpcChannelMap {
  'workspace:getContext': { req: undefined; res: WorkspaceContextPayload };
  'workspace:switchProject': { req: { workspaceDir: string }; res: WorkspaceContextPayload };
  'project:openOrCreate': { req: OpenOrCreateProjectInput; res: WorkspaceContextPayload };
  'settings:update': { req: Partial<MatrixSettings>; res: MatrixSettings };
  'conversation:createNode': {
    req: { title: string; phase?: ConversationPhase; role?: AgentRole; provider?: ProviderId; modelId?: string; apiKeyId?: string | null; thinkingLevel?: ThinkingLevel; groupId?: string | null; parentNodeId?: string | null; isTemporary?: boolean };
    res: { node: ConversationNodeRecord; overlay: ConversationNodeOverlay; edge?: ConversationEdgeRecord; handoffMarkdown?: string };
  };
  'conversation:updateNode': {
    req: { nodeId: string; title?: string; phase?: ConversationPhase; groupId?: string | null; isTemporary?: boolean; provider?: ProviderId; modelId?: string; apiKeyId?: string | null; thinkingLevel?: string; orchestrateEnabled?: boolean; orchestrationOverride?: import('../../../../packages/shared-types/src/index.ts').ChatOrchestrationOverride };
    res: { nodeId: string; title?: string; overlay: ConversationNodeOverlay };
  };
  'conversation:linkNodes': {
    req: { sourceNodeId: string; targetNodeId: string; reason?: string; handoffMode?: 'merge' | 'overwrite' };
    res: { edge: ConversationEdgeRecord; handoffMarkdown: string; unlinkedSourceIds?: string[] };
  };
  'conversation:unlinkNodes': { req: { sourceNodeId: string; targetNodeId: string }; res: { unlinked: boolean } };
  'conversation:upsertGroup': { req: { id?: string; name: string; color?: GroupColor; description?: string }; res: ConversationGroupRecord };
  'conversation:deleteGroup': { req: { groupId: string }; res: { deleted: boolean } };
  'conversation:purgeTempNodes': { req: { nodeId?: string } | undefined; res: { purgedCount: number; purgedNodeIds: string[] } };
  'automation:list': { req: undefined; res: AutomationRecord[] };
  'automation:create': { req: CreateAutomationInput; res: AutomationRecord };
  'automation:delete': { req: { automationId: string }; res: { deleted: boolean } };
  'automation:invoke': { req: { automationId: string; parentNodeId: string }; res: InvokeAutomationResult };
  'orchestrator:dispatchTurn': { req: DispatchTurnInput; res: DispatchTurnResult };
  'orchestrator:getNodeTranscript': { req: { nodeId: string }; res: { nodeId: string; transcript: NodeTurnEntry[]; checkpoints: string[]; activeRunId?: string } };
  'sandbox:execCommand': { req: { command: string; bypassSandbox?: boolean }; res: SandboxExecResult };
  'sandbox:rollbackCheckpoint': { req: { nodeId: string; checkpointId?: string }; res: { rolledBack: boolean; checkpointId: string; revertedSpans: number } };
  'vault:updateKey': { req: UpdateApiKeyInput; res: { updated: boolean; id: string; status: ApiKeyStatus } };
  'vault:deleteKey': { req: { id: string }; res: { deleted: boolean; id: string } };
  'vault:discoverModels': { req: { apiKeyId: string }; res: { apiKeyId: string; provider: ProviderId; models: DiscoveredModelView[]; source: 'live' | 'catalog' } };
  'vault:listKeyModels': { req: { apiKeyId: string }; res: { apiKeyId: string; provider: ProviderId; models: KeyModelEntryView[] } };
  'vault:setModelPreferences': {
    req: { modelRecordId?: string; provider?: ProviderId; modelId?: string; isVisible?: boolean; defaultThinkingLevel?: ThinkingLevel };
    res: { updated: boolean };
  };
  'vault:bulkSetModelVisibility': {
    req: { apiKeyId: string; mode?: 'all' | 'none' | 'free'; visibleIds?: string[] };
    res: { updatedCount: number };
  };
  'customizations:getCatalog': { req: undefined; res: CustomizationsCatalogPayload };
  'memory:reopenDeadEnd': { req: { deadEndId: string; reason: string }; res: { reopened: boolean; deadEnd: DeadEndView | null } };
  'dialog:pickFolder': { req: PickFolderInput | undefined; res: PickFolderResult };
  'workspace:listDir': { req: ListDirInput | undefined; res: ListDirResult };
  'workspace:createDir': { req: CreateDirInput; res: CreateDirResult };
  'workspace:setArchived': { req: { workspaceDir: string; archived: boolean }; res: { workspaceDir: string; archivedAt: string | null } };
  'workspace:listRegistry': { req: { includeArchived?: boolean } | undefined; res: { active: WorkspaceRegistryItem[]; archived: WorkspaceRegistryItem[] } };
  'quickChat:list': { req: { includeArchived?: boolean } | undefined; res: { active: QuickChatConversationView[]; archived: QuickChatConversationView[] } };
  'quickChat:create': { req: { title?: string; provider?: ProviderId; modelId?: string; apiKeyId?: string | null } | undefined; res: { conversation: QuickChatConversationView } };
  'quickChat:update': { req: { conversationId: string; title?: string; provider?: ProviderId; modelId?: string; apiKeyId?: string | null; thinkingLevel?: string; orchestrateEnabled?: boolean; orchestrationOverride?: import('../../../../packages/shared-types/src/index.ts').ChatOrchestrationOverride }; res: { conversation: QuickChatConversationView } };
  'quickChat:setArchived': { req: { conversationId: string; archived: boolean }; res: { conversationId: string; archivedAt: string | null } };
  'quickChat:getTranscript': { req: { conversationId: string }; res: { conversation: QuickChatConversationView; transcript: PersistedTurnView[]; activeRunId?: string } };
  'quickChat:promoteToProject': { req: PromoteProjectInput; res: PromoteProjectResult };
  // DEV_COMPAT(MX-141): remove legacy impromptu:* IPC contracts before v1.0.0 release
  'impromptu:list': { req: { includeArchived?: boolean } | undefined; res: { active: QuickChatConversationView[]; archived: QuickChatConversationView[] } };
  'impromptu:create': { req: { title?: string; provider?: ProviderId; modelId?: string; apiKeyId?: string | null } | undefined; res: { conversation: QuickChatConversationView } };
  'impromptu:update': { req: { conversationId: string; title?: string; provider?: ProviderId; modelId?: string; apiKeyId?: string | null; thinkingLevel?: string; orchestrateEnabled?: boolean; orchestrationOverride?: import('../../../../packages/shared-types/src/index.ts').ChatOrchestrationOverride }; res: { conversation: QuickChatConversationView } };
  'impromptu:setArchived': { req: { conversationId: string; archived: boolean }; res: { conversationId: string; archivedAt: string | null } };
  'impromptu:getTranscript': { req: { conversationId: string }; res: { conversation: QuickChatConversationView; transcript: PersistedTurnView[]; activeRunId?: string } };
  'impromptu:promoteToProject': { req: PromoteProjectInput; res: PromoteProjectResult };
  'conversation:saveLayout': { req: SaveLayoutInput; res: { savedCount: number; positions: Record<string, { x: number; y: number }> } };
  'automation:update': { req: UpdateAutomationInput; res: AutomationRecord };
  'orchestrator:startTurn': { req: StartTurnInput; res: StartTurnResult };
  'orchestrator:updatePendingMessage': { req: import('./harness-contracts.ts').UpdatePendingMessageInput; res: { updated: boolean } };
  'orchestrator:deletePendingMessage': { req: import('./harness-contracts.ts').DeletePendingMessageInput; res: { deleted: boolean } };
  'vault:listAvailableModels': { req: undefined; res: { models: AvailableModelOption[]; defaultProvider: ProviderId; defaultModelId: string } };
  'mcp:upsertServer': { req: McpServerUpsertInput; res: McpServerCatalogItem };
  'mcp:deleteServer': { req: { serverId: string; scope: 'workspace' | 'global' }; res: { deleted: boolean; serverId: string } };
  'mcp:probeTools': { req: { serverId: string; scope?: 'workspace' | 'global' }; res: McpProbeToolsResult };
  'mcp:inspectServer': { req: { serverId: string; timeoutMs?: number; trustWorkspaceServer?: boolean }; res: McpServerCatalogItem & { source: 'live' | 'fallback'; error?: string } };
  'mcp:setToolEnabled': { req: { serverId: string; toolName: string; enabled: boolean; scope?: 'global' | 'workspace' }; res: McpServerCatalogItem };
  'mcp:callTool': { req: { serverId: string; toolName: string; arguments?: Record<string, unknown>; reapprove?: boolean; timeoutMs?: number }; res: { ok: boolean; content: unknown; text: string; isError?: boolean; hashDrift?: boolean; error?: string } };
  'mcp:readResource': { req: { serverId: string; uri: string; timeoutMs?: number }; res: { ok: boolean; contents: unknown; text: string; error?: string } };
  'mcp:getPrompt': { req: { serverId: string; name: string; arguments?: Record<string, string>; timeoutMs?: number }; res: { ok: boolean; description?: string; messages: unknown; text: string; error?: string } };
  'mcp:scanImportSources': { req: { includeDisabled?: boolean } | undefined; res: { candidates: SanitizedMcpImportCandidate[] } };
  'mcp:parseImportJson': { req: { rawJson: string }; res: { candidates: McpImportCandidate[] } };
  'mcp:importServers': { req: { scope: 'global' | 'workspace'; candidates: Array<McpImportCandidate | SanitizedMcpImportCandidate>; selectedIds?: string[]; migrateSecrets?: boolean }; res: McpImportResult };
  'mcp:getDiagnostics': { req: { serverId?: string; workspaceId?: string } | undefined; res: { diagnostics: McpServerDiagnosticRecord[] } };
  'mcp:getLogs': { req: { serverId: string; limit?: number; workspaceId?: string }; res: { serverId: string; logs: McpLogEntry[] } };
  'mcp:restartServer': { req: { serverId: string; workspaceId?: string }; res: { ok: boolean; serverId: string; poolKey: string; status: McpHealthStatus } };
  'browser:getState': { req: undefined; res: Record<string, unknown> };
  'browser:refreshFrame': { req: { serverId?: string } | undefined; res: Record<string, unknown> };
  'browser:navigate': { req: { url: string; width?: number; height?: number; deviceScaleFactor?: number; preset?: string }; res: Record<string, unknown> };
  'browser:setViewport': { req: { width?: number; height?: number; deviceScaleFactor?: number; preset?: string; serverId?: string }; res: Record<string, unknown> };
  'browser:setHeadless': { req: { headless: boolean; serverId?: string } ; res: Record<string, unknown> };
  'browser:popOut': { req: { url?: string } | undefined; res: { ok: boolean; url?: string } };
  'skills:upsert': { req: SkillUpsertInput; res: ScannedSkillItem };
  'skills:delete': { req: { scope: 'workspace' | 'global'; slug: string }; res: { deleted: boolean; skillPath: string } };
  'skills:read': { req: { skillPath: string }; res: SkillReadResult };
  'memory:searchAll': { req: DualScopeMemorySearchInput | undefined; res: DualScopeMemoryResult };
  'provenance:reconcileWorkspace': { req: undefined; res: { renamed: number; deleted: number; reconciled: number } };
  'conversation:listExternalSources': { req: { source?: 'all' | 'antigravity' | 'claude-code' | 'codex' } | undefined; res: { conversations: ExternalConversationSummary[] } };
  'conversation:importExternal': {
    req: { source: 'antigravity' | 'claude-code' | 'codex'; externalId?: string; filePath?: string; mode?: 'read-only' | 'forkable' };
    res: { rootNodeId: string; nodeIds: string[]; edgeCount: number; turnCount: number; readOnly: boolean; source: string; alreadyImported: boolean };
  };
  'conversation:forkNode': {
    req: { sourceNodeId: string; title?: string; provider?: ProviderId; modelId?: string };
    res: { node: ConversationNodeRecord; edge: ConversationEdgeRecord };
  };
}
