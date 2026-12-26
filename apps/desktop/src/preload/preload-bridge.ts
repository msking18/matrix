/**
 * @fileoverview Frozen Electron `contextBridge` preload API exposing strictly typed,
 * write-only vault and read-only telemetry/DAG IPC methods (`apps/desktop`, ADR D10 Layer 6).
 */

import type {
  BackgroundTaskFilter,
  BackgroundTaskStatus,
} from '../ipc/background-tasks-contracts.ts';
import type {
  DagFilterOptions,
  DesktopIpcChannelMap,
  FinOpsDashboardPayload,
  HardwareDashboardPayload,
  MaskedApiKeyView,
  ReactFlowGraphPayload,
  StoreApiKeyInput,
} from '../ipc/ipc-contracts.ts';

/** Allowlisted IPC channels permitted across the Electron preload boundary. */
export const ALLOWED_DESKTOP_IPC_CHANNELS: ReadonlySet<keyof DesktopIpcChannelMap> = new Set([
  'vault:storeKey', 'vault:listMaskedKeys', 'vault:updateKey', 'vault:deleteKey', 'vault:discoverModels',
  'vault:listAvailableModels', 'vault:listKeyModels', 'vault:setModelPreferences', 'vault:bulkSetModelVisibility',
  'vault:setSecret', 'vault:listSecrets', 'vault:deleteSecret', 'workspace:getTrust', 'workspace:setTrust', 'workspace:setVaultAllowlist', 'mcp:migratePlaintextSecrets',
  'mcp:startOAuth', 'mcp:getOAuthStatus', 'mcp:disconnectOAuth',
  'dag:getWorkspaceGraph', 'dag:hotSwapNodeModel', 'dag:forkArena', 'dag:promoteArenaWinner',
  'conversation:createNode', 'conversation:updateNode', 'conversation:linkNodes', 'conversation:unlinkNodes',
  'conversation:upsertGroup', 'conversation:deleteGroup', 'conversation:purgeTempNodes', 'conversation:saveLayout',
  'conversation:listExternalSources', 'conversation:importExternal', 'conversation:forkNode',
  'automation:list', 'automation:create', 'automation:update', 'automation:delete', 'automation:invoke',
  'automations:listTemplates', 'automations:installTemplate', 'automations:listWorkflows', 'automations:getWorkflow',
  'automations:saveWorkflow', 'automations:listSchedules', 'automations:upsertSchedule', 'automations:deleteSchedule',
  'automations:listInbox', 'automations:markInboxRead', 'automations:runWorkflow', 'automations:promoteRunToChat',
  'orchestrator:dispatchTurn', 'orchestrator:startTurn', 'orchestrator:updatePendingMessage', 'orchestrator:deletePendingMessage', 'orchestrator:revertTurn', 'orchestrator:getNodeTranscript', 'sandbox:execCommand', 'sandbox:rollbackCheckpoint',
  'dialog:pickFolder', 'workspace:getContext', 'workspace:switchProject', 'workspace:listDir', 'workspace:createDir',
  'workspace:setArchived', 'workspace:listRegistry', 'workspace:readFile', 'project:openOrCreate', 'settings:update',
  'quickChat:list', 'quickChat:create', 'quickChat:update', 'quickChat:setArchived', 'quickChat:getTranscript', 'quickChat:promoteToProject',
  // DEV_COMPAT(MX-141): remove legacy impromptu:* allowlist entries before v1.0.0 release
  'impromptu:list', 'impromptu:create', 'impromptu:update', 'impromptu:setArchived', 'impromptu:getTranscript', 'impromptu:promoteToProject',
  'customizations:getCatalog', 'mcp:upsertServer', 'mcp:deleteServer', 'mcp:probeTools',
  'mcp:inspectServer', 'mcp:setToolEnabled', 'mcp:callTool', 'mcp:readResource', 'mcp:getPrompt',
  'mcp:scanImportSources', 'mcp:parseImportJson', 'mcp:importServers', 'mcp:getDiagnostics', 'mcp:getLogs', 'mcp:restartServer',
  'browser:getState', 'browser:refreshFrame', 'browser:navigate', 'browser:setViewport', 'browser:setHeadless', 'browser:popOut',
  'skills:upsert', 'skills:delete', 'skills:read', 'memory:searchAll', 'memory:reopenDeadEnd',
  'rules:upsert', 'rules:delete', 'rules:read',
  'subagent:list', 'subagent:get', 'subagent:cancel', 'subagent:revert', 'subagent:sendMessage', 'subagent:dismiss',
  'tasks:list', 'tasks:get', 'tasks:kill', 'tasks:clear',
  'agentTasks:list', 'agentTasks:set', 'agentTasks:create', 'agentTasks:update', 'agentTasks:reorder', 'agentTasks:delete', 'agentTasks:cloneForBranch',
  'swarm:list', 'swarm:get', 'swarm:spawn', 'swarm:cancel', 'swarm:sendMessage', 'swarm:pauseWorker', 'swarm:resumeWorker', 'swarm:cancelWorker', 'swarm:revertWorker', 'swarm:getArtifact', 'swarm:resolveConflict',
  'workspace:getSettings', 'workspace:updateSettings', 'workspace:resetSettings', 'orchestrator:resolveToolApproval',
  'dashboard:getFinOpsSummary', 'dashboard:getHardwareTelemetry', 'hardware:unloadLocalModel', 'finops:updateModelPricing', 'checkpoints:cleanup',
  'provenance:reconcileWorkspace',
  'notifications:list', 'notifications:markRead', 'notifications:markAllRead', 'notifications:dismiss', 'notifications:clear',
]);

/** Typed preload bridge exposed to the sandboxed Renderer via `contextBridge`. */
export interface MatrixPreloadApi {
  /** Seals and stores a provider API key without ever returning plaintext. */
  storeApiKey(input: StoreApiKeyInput): Promise<MaskedApiKeyView>;
  /** Lists sanitized API key metadata cards for the FinOps/Vault UI. */
  listMaskedKeys(): Promise<MaskedApiKeyView[]>;
  /** Fetches the `@xyflow/react` DAG graph for the active workspace. */
  getWorkspaceGraph(filter?: DagFilterOptions): Promise<ReactFlowGraphPayload>;
  /** Performs a mid-flight model hot-swap with structured handoff creation. */
  hotSwapNodeModel(
    input: DesktopIpcChannelMap['dag:hotSwapNodeModel']['req'],
  ): Promise<DesktopIpcChannelMap['dag:hotSwapNodeModel']['res']>;
  /** Forks parallel model contender branches inside isolated workspaces. */
  forkArena(
    input: DesktopIpcChannelMap['dag:forkArena']['req'],
  ): Promise<DesktopIpcChannelMap['dag:forkArena']['res']>;
  /** Promotes an arena winner, merges its worktree, and cleans up losing contenders. */
  promoteArenaWinner(
    input: DesktopIpcChannelMap['dag:promoteArenaWinner']['req'],
  ): Promise<DesktopIpcChannelMap['dag:promoteArenaWinner']['res']>;
  /** Loads aggregated FinOps spend, quota, and Code Survival ROI metrics. */
  getFinOpsSummary(
    req: DesktopIpcChannelMap['dashboard:getFinOpsSummary']['req'],
  ): Promise<FinOpsDashboardPayload>;
  /** Fetches live CPU, RAM, GPU VRAM, and local model residency telemetry. */
  getHardwareTelemetry(): Promise<HardwareDashboardPayload>;
  /** Unloads an active local Ollama model from GPU VRAM. */
  unloadLocalModel(
    modelId: string,
  ): Promise<DesktopIpcChannelMap['hardware:unloadLocalModel']['res']>;
  /** Lists active and optionally terminal sub-agent runs. */
  listSubagents(
    parentNodeId?: string,
    includeTerminal?: boolean,
  ): Promise<DesktopIpcChannelMap['subagent:list']['res']>;
  /** Dismisses a terminal sub-agent run from the sidebar/store. */
  subagentDismiss(
    subagentId: string,
  ): Promise<DesktopIpcChannelMap['subagent:dismiss']['res']>;
  /** Lists tracked background tasks, optionally filtered by status/kind/nodeId. */
  tasksList(filter?: BackgroundTaskFilter): Promise<DesktopIpcChannelMap['tasks:list']['res']>;
  /** Fetches a single tracked background task by ID. */
  tasksGet(taskId: string): Promise<DesktopIpcChannelMap['tasks:get']['res']>;
  /** Terminates a running background task by ID. */
  tasksKill(taskId: string): Promise<DesktopIpcChannelMap['tasks:kill']['res']>;
  /** Clears terminal background tasks (optionally filtered by status). */
  tasksClear(status?: BackgroundTaskStatus): Promise<DesktopIpcChannelMap['tasks:clear']['res']>;
}

/**
 * Builds an immutable (`Object.freeze`) preload API bridge that validates channel
 * membership against `ALLOWED_DESKTOP_IPC_CHANNELS` before invoking `ipcRenderer`.
 *
 * @param invoke Transport callback forwarding validated IPC calls to the Main process.
 * @returns Frozen `MatrixPreloadApi` object safe for `contextBridge.exposeInMainWorld`.
 */
export function createMatrixPreloadApi(
  invoke: (channel: keyof DesktopIpcChannelMap, payload?: unknown) => Promise<unknown>,
): MatrixPreloadApi {
  const forward = <K extends keyof DesktopIpcChannelMap>(
    channel: K,
    payload: DesktopIpcChannelMap[K]['req'],
  ): Promise<DesktopIpcChannelMap[K]['res']> => {
    if (!ALLOWED_DESKTOP_IPC_CHANNELS.has(channel)) {
      return Promise.reject(new Error(`Unauthorized IPC channel: ${String(channel)}`));
    }
    return invoke(channel, payload) as Promise<DesktopIpcChannelMap[K]['res']>;
  };

  return Object.freeze({
    storeApiKey: (input: StoreApiKeyInput) => forward('vault:storeKey', input),
    listMaskedKeys: () => forward('vault:listMaskedKeys', undefined),
    getWorkspaceGraph: (filter?: DagFilterOptions) =>
      forward('dag:getWorkspaceGraph', filter ? { filter } : undefined),
    hotSwapNodeModel: (input: DesktopIpcChannelMap['dag:hotSwapNodeModel']['req']) =>
      forward('dag:hotSwapNodeModel', input),
    forkArena: (input: DesktopIpcChannelMap['dag:forkArena']['req']) =>
      forward('dag:forkArena', input),
    promoteArenaWinner: (input: DesktopIpcChannelMap['dag:promoteArenaWinner']['req']) =>
      forward('dag:promoteArenaWinner', input),
    getFinOpsSummary: (req: DesktopIpcChannelMap['dashboard:getFinOpsSummary']['req']) =>
      forward('dashboard:getFinOpsSummary', req),
    getHardwareTelemetry: () => forward('dashboard:getHardwareTelemetry', undefined),
    unloadLocalModel: (modelId: string) => forward('hardware:unloadLocalModel', { modelId }),
    listSubagents: (parentNodeId?: string, includeTerminal?: boolean) =>
      forward('subagent:list', { parentNodeId, includeTerminal }),
    subagentDismiss: (subagentId: string) => forward('subagent:dismiss', { subagentId }),
    tasksList: (filter?: BackgroundTaskFilter) => forward('tasks:list', filter),
    tasksGet: (taskId: string) => forward('tasks:get', { taskId }),
    tasksKill: (taskId: string) => forward('tasks:kill', { taskId }),
    tasksClear: (status?: BackgroundTaskStatus) => forward('tasks:clear', status ? { status } : undefined),
  });
}
