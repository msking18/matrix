/**
 * @fileoverview Interactive workbench, folder browser, global registry, SSE turn streaming,
 * MCP/Skill CRUD, dual-scope memory, and FinOps timeframe IPC contracts (`apps/desktop`, ADR D14).
 */

import type { AgentRole, ProviderId, ThinkingLevel } from '../../../../packages/shared-types/src/index.ts';
import type { TurnConcurrencyMode } from '../server/turns/runtime/run-queue.helper.ts';
import type { McpApprovalPolicy, McpOAuthConfig } from '../server/customizations/mcp-registry.helper.ts';

/** Supported FinOps dashboard time aggregation windows. */
export type FinOpsTimeframe = 'live' | 'today' | '7d' | '30d' | 'all';

/** Primary chat execution mode. */
export type ChatMode = 'project' | 'quick_chat';
// DEV_COMPAT(MX-141): drop legacy 'impromptu' mode union member before v1.0.0 release
export type ChatModeInput = 'project' | 'quick_chat' | 'impromptu';
// DEV_COMPAT(MX-141): drop legacy 'impromptu' normalization before v1.0.0 release
export const normalizeChatMode = (mode?: string): ChatMode => (mode === 'project' ? 'project' : 'quick_chat');
/** True if a mode string represents Quick Chat (including legacy 'impromptu'). */
// DEV_COMPAT(MX-141): simplify to mode === 'quick_chat' before v1.0.0 release
export const isQuickChatMode = (mode?: string): boolean => mode === 'quick_chat' || mode === 'impromptu';

/** Request payload for native OS folder selection (`dialog:pickFolder`). */
export interface PickFolderInput { title?: string; defaultPath?: string; }

/** Result returned from native OS folder selection or fallback trigger. */
export interface PickFolderResult { cancelled: boolean; path: string | null; fallbackRequired?: boolean; reason?: string; }

/** Request payload for listing subdirectories (`workspace:listDir`). */
export interface ListDirInput { dirPath?: string; includeHidden?: boolean; }

/** Single subdirectory entry returned by `workspace:listDir`. */
export interface DirEntryView { name: string; path: string; isGitRepo: boolean; }

/** Directory listing response with navigation roots and child folders. */
export interface ListDirResult { currentPath: string; parentPath: string | null; roots: string[]; entries: DirEntryView[]; }

/** Request payload for creating a folder (`workspace:createDir`). */
export interface CreateDirInput { parentPath: string; name: string; }

/** Result returned after creating a new subdirectory. */
export interface CreateDirResult { createdPath: string; name: string; }

/** Workspace registry record stored in global SQLite (`workspace:listRegistry`). */
export interface WorkspaceRegistryItem {
  workspaceId: string; workspaceDir: string; workspaceName: string; vcsKind: string; lastOpenedAt: string; archivedAt: string | null;
}

/** Global quick chat conversation summary and metadata (`~/.matrix/global.db`). */
export interface QuickChatConversationView {
  id: string; title: string; provider: ProviderId; modelId: string; activeApiKeyId?: string | null; totalCostUsd: number; totalTokens: number;
  totalInputTokens?: number; totalOutputTokens?: number; totalInputCostUsd?: number; totalOutputCostUsd?: number;
  archivedAt: string | null; workingDir?: string | null; defaultTempDir?: string; approvedCapabilities?: string[];
  promotedWorkspaceDir: string | null; promotedNodeId: string | null;
  thinkingLevel?: ThinkingLevel; orchestrateEnabled?: boolean; orchestrationOverride?: import('../../../../packages/shared-types/src/index.ts').ChatOrchestrationOverride; createdAt: string; updatedAt: string;
}
// DEV_COMPAT(MX-141): remove ImpromptuConversationView alias before v1.0.0 release
export type ImpromptuConversationView = QuickChatConversationView;

/** Request payload for promoting a quick chat into a workspace project. */
export interface PromoteProjectInput {
  conversationId: string; mode: 'NEW' | 'LOCAL'; path: string; name?: string; initGit?: boolean; title?: string;
}

/** Result returned after promoting a quick chat conversation into a project node. */
export interface PromoteProjectResult {
  workspace: Record<string, unknown>; nodeId: string; migratedTurns: number;
}

/** Attachment descriptor submitted with a user turn (`orchestrator:startTurn`). */
export interface HarnessAttachmentInput {
  kind: 'file' | 'image' | 'text'; name: string; path?: string; mimeType?: string;
  sizeBytes: number; contentBase64?: string; textContent?: string;
}

/** Ordered SSE and persisted event discriminators emitted during an agent turn. */
export type TurnStreamEventType =
  | 'turn_started' | 'thought_delta' | 'tool_start' | 'tool_diff' | 'tool_result'
  | 'assistant_delta' | 'status' | 'turn_completed' | 'turn_error' | 'turn_aborted';

/** Single structured streaming or replayed trace event for a turn run. */
export interface TurnStreamEvent {
  runId: string; turnId: string; seq: number; eventType: TurnStreamEventType;
  toolName?: string; payload: Record<string, unknown>; createdAt: string;
}

/** Persisted user/assistant/system turn entry returned for harness transcripts. */
export interface PersistedTurnView {
  id: string; turnIndex: number; role: 'user' | 'assistant' | 'system'; status: string;
  provider: ProviderId; modelId: string; content: string; reasoningText?: string;
  attachments: Array<{ kind: string; name: string; path?: string; sizeBytes?: number }>;
  skills: string[]; mcpTools: string[]; checkpointId?: string;
  inputTokens?: number; outputTokens?: number; inputCostUsd?: number; outputCostUsd?: number;
  costUsd: number; totalTokens: number; createdAt: string; completedAt?: string; events?: TurnStreamEvent[];
}

/** Request payload for initiating a streaming turn (`orchestrator:startTurn`). */
export interface StartTurnInput {
  mode: ChatModeInput; nodeId?: string; conversationId?: string; workspaceId?: string; concurrencyMode?: TurnConcurrencyMode;
  prompt: string; provider?: ProviderId; modelId?: string; apiKeyId?: string | null; thinkingLevel?: ThinkingLevel; orchestrate?: boolean;
  skillNames?: string[]; filePaths?: string[]; folderPaths?: string[]; mcpServerIds?: string[]; attachments?: HarnessAttachmentInput[];
}

/** Response returned synchronously when starting or gating a turn run. */
export interface StartTurnResult {
  status: 'STARTED' | 'CLARIFICATION_REQUIRED' | 'QUEUED' | 'STEERED'; runId?: string; turnId: string; queuePosition?: number; queueItemId?: string;
  userTurnId?: string; userTurnIndex?: number;
  clarificationPrompt?: string; checkpointId?: string; transcript?: PersistedTurnView[];
}

/** Request payload for editing a still-pending queued or steered message before consumption. */
export interface UpdatePendingMessageInput {
  mode: ChatModeInput;
  nodeId?: string;
  conversationId?: string;
  workspaceId?: string;
  kind: 'queued' | 'steered';
  itemId: string;
  runId?: string;
  prompt: string;
}

/** Request payload for deleting a still-pending queued or steered message before consumption. */
export interface DeletePendingMessageInput {
  mode: ChatModeInput;
  nodeId?: string;
  conversationId?: string;
  workspaceId?: string;
  kind: 'queued' | 'steered';
  itemId: string;
  runId?: string;
}

/** Merged cloud/local model choice returned by `vault:listAvailableModels`. */
export interface AvailableModelOption {
  id: string; provider: ProviderId; modelId: string; displayName: string;
  tier: 'cloud' | 'local'; source: 'vault' | 'ollama' | 'catalog'; contextWindow: number;
  supportsTools: boolean; supportsThinking: boolean; supportsCaching: boolean; isLoadedInVram: boolean;
  defaultThinkingLevel?: ThinkingLevel;
  apiKeyId?: string; keyLabel?: string; keyHint?: string; isFreeTier?: boolean;
}

/** Request payload for reverting a conversation to a prior user turn (`orchestrator:revertTurn`). */
export interface RevertTurnInput {
  mode: ChatModeInput; nodeId?: string; conversationId?: string; targetTurnId: string;
}

/** Result returned after aborting any active run, restoring files, and returning a pre-fill draft. */
export interface RevertTurnResult {
  ok: boolean; abortedActiveRun: boolean; revertedTurnCount: number; restoredFiles: string[];
  draft: {
    prompt: string;
    attachments: Array<{ name: string; mimeType: string; sizeBytes: number; textPreview?: string; path?: string }>;
    skills: string[]; mcpTools: string[];
  };
}

/** Request payload for reading a contained text file from the active workspace or quick chat folder (`workspace:readFile`). */
export interface WorkspaceReadFileInput { filePath: string; conversationId?: string; }

/** Bounded UTF-8 text or image preview returned by `workspace:readFile`. */
export interface WorkspaceReadFileResult {
  filePath: string; content: string; lineCount: number; sizeBytes: number; truncated: boolean;
  isImage?: boolean; mimeType?: string; imageDataUrl?: string;
}

/** Harness-specific IPC channels merged into `WorkbenchIpcChannelMap`. */
export interface HarnessIpcChannelMap {
  'orchestrator:revertTurn': { req: RevertTurnInput; res: RevertTurnResult };
  'workspace:readFile': { req: WorkspaceReadFileInput; res: WorkspaceReadFileResult };
}

/** Manual or discovered MCP tool schema descriptor. */
export interface McpToolSchemaInput {
  name: string; description: string; parametersSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>; annotations?: Record<string, unknown>;
}

/** Request payload for creating or updating an MCP server definition (`mcp:upsertServer`). */
export interface McpServerUpsertInput {
  scope: 'workspace' | 'global'; serverId: string; transport: 'stdio' | 'sse' | 'streamable-http';
  mode: 'eager' | 'lazy'; enabled?: boolean; command?: string; args?: string[]; envKeys?: string[]; env?: Record<string, string>;
  url?: string; headers?: Record<string, string>; disabledTools?: string[]; manualTools?: McpToolSchemaInput[];
  persistent?: boolean; perWorkspace?: boolean; approvalPolicy?: McpApprovalPolicy; oauth?: McpOAuthConfig;
}

/** Result returned from live or fallback MCP server tool discovery and SHA-256 pinning. */
export interface McpProbeToolsResult {
  serverId: string; ok: boolean; source: 'live' | 'fallback';
  pinnedTools: Array<{ name: string; mode: 'eager' | 'lazy'; pinnedHash: string; description?: string; inputSchema?: Record<string, unknown>; outputSchema?: Record<string, unknown>; annotations?: Record<string, unknown>; enabled?: boolean }>;
  error?: string;
}

/** Request payload for creating or updating a workspace/global `SKILL.md` manifest. */
export interface SkillUpsertInput {
  scope: 'workspace' | 'global'; slug: string; name?: string; description: string; body: string;
}

/** Full skill markdown content and metadata returned by `skills:read`. */
export interface SkillReadResult {
  name: string; description: string; body: string; skillPath: string; source: string; editable: boolean;
}

/** Request payload for dual-scope `.ag-memory-mcp` search (`memory:searchAll`). */
export interface DualScopeMemorySearchInput {
  scope?: 'all' | 'project' | 'global'; category?: string; query?: string; limit?: number; includeRecent?: boolean;
}

/** Normalized knowledge node view read from global `~/.ag-memory-mcp/global.db`. */
export interface GlobalMemoryNodeView {
  id: string; scope: 'global'; category: string; title: string; summary: string;
  tags: string[]; techStack?: string; sourceProject?: string | null; updatedAt: string;
}

/** Per-project grouped `.ag-memory-mcp` search result entry. */
export interface ProjectMemoryGroup {
  workspaceDir: string; workspaceName: string; isActive: boolean; initialized: boolean;
  nodes: Array<Record<string, unknown>>; deadEnds: Array<Record<string, unknown>>;
}

/** Unified project and global `.ag-memory-mcp` search result (`memory:searchAll`). */
export interface DualScopeMemoryResult {
  projectInitialized: boolean; globalAvailable: boolean;
  projectNodes: Array<Record<string, unknown>>; globalNodes: GlobalMemoryNodeView[]; deadEnds: Array<Record<string, unknown>>;
  projectGroups?: ProjectMemoryGroup[];
}

/** Request payload for persisting or resetting node canvas `(x, y)` coordinates. */
export interface SaveLayoutInput { positions: Record<string, { x: number; y: number }>; reset?: boolean; }

/** Request payload for updating an existing automation or macro (`automation:update`). */
export interface UpdateAutomationInput {
  id: string; title?: string; kind?: 'SUB_AGENT' | 'MACRO'; description?: string;
  commandOrPrompt?: string; role?: AgentRole; provider?: ProviderId; modelId?: string;
}
