/**
 * @fileoverview Helper wiring `spawn_subagent`, `check_subagent`, `cancel_subagent`,
 * and `revert_subagent` tool hooks to `SubAgentManager` (with fallback to direct delegation).
 */
import type { LLMProviderAdapter, NormalizedToolCall, ProviderId, ThinkingLevel } from '../../../../../packages/shared-types/src/index.ts';
import type { ToolExecContext } from '../turns/tools/agent-tools-executor.ts';
import type { CustomizationsScanner } from '../customizations/customizations-scanner.ts';
import type { McpRegistryService } from '../customizations/mcp-registry-service.ts';
import type { SkillsManagerService } from '../customizations/skills-manager-service.ts';
import type { WorkspaceTasksRepository } from '../../../../../packages/storage/src/index.ts';
import { stopScopedProcessesForPath, type BackgroundTaskManager } from '../turns/runtime/background-task-manager.ts';
import type { FileLeaseGuard } from '../turns/guards/file-lease-guard.ts';
import type { SwarmArtifactStore } from '../swarm/swarm-artifact-store.ts';
import type { SwarmIpcMailbox } from '../swarm/swarm-ipc-mailbox.ts';
import type { SwarmWorktreeCoordinator } from '../swarm/swarm-worktree-coordinator.ts';
import type { SubAgentManager } from './subagent-manager.ts';
import { type OrchestrationSettingsView, runSubAgentDelegation, type SubAgentDelegationParams } from './subagent-runner.ts';
import { clampDelegationBudget, type UserBudgetCeiling } from '../turns/context/budget-telemetry.helper.ts';

/** Workspace slice required by {@link buildSubAgentToolHooks}. */
export interface SubAgentWiringWorkspace {
  workspaceDir: string;
  projectId: string;
  turnsRepo: SubAgentDelegationParams['rt'] extends infer R ? R extends { turnsRepo?: infer T } ? T : never : never;
  dagLifecycle?: { deleteNode(id: string, cascade?: boolean): unknown };
  dagRepo: NonNullable<SubAgentDelegationParams['rt']>['dagRepo'];
  usageRepo: NonNullable<SubAgentDelegationParams['rt']>['usageRepo'];
  provRepo: NonNullable<SubAgentDelegationParams['rt']>['provRepo'];
  turnService: NonNullable<SubAgentDelegationParams['rt']>['turnService'];
  scanner: CustomizationsScanner;
  skillsManager: SkillsManagerService;
  mcpRegistry: McpRegistryService;
  dlpFirewall: NonNullable<SubAgentDelegationParams['rt']>['dlpFirewall'];
  subagentManager?: SubAgentManager;
  backgroundTaskManager?: BackgroundTaskManager;
  tasksRepo?: WorkspaceTasksRepository;
  fileLeaseGuard?: FileLeaseGuard;
  isSharedTree?: boolean;
  artifactStore?: SwarmArtifactStore;
  mailbox?: SwarmIpcMailbox;
  worktreeCoordinator?: SwarmWorktreeCoordinator;
  swarmArtifactStore?: SwarmArtifactStore;
  swarmMailbox?: SwarmIpcMailbox;
  swarmWorktreeCoordinator?: SwarmWorktreeCoordinator;
}

/** Input parameters for {@link buildSubAgentToolHooks}. */
export interface BuildSubAgentHooksParams {
  ws: SubAgentWiringWorkspace | null;
  subagentManager?: SubAgentManager;
  parentTarget: SubAgentDelegationParams['parentTarget'];
  settings?: OrchestrationSettingsView;
  sig: AbortSignal;
  ckptId?: string;
  turnId?: string;
  batchId?: string;
  fsWorkingDir?: string;
  memoryWorkspaceDir?: string;
  workspaceSettings?: ToolExecContext['workspaceSettings'];
  authorizeTool?: ToolExecContext['authorizeTool'];
  scanner?: CustomizationsScanner;
  skillsManager?: SkillsManagerService;
  mcpRegistry?: McpRegistryService;
  tasksRepo?: WorkspaceTasksRepository;
  fileLeaseGuard?: FileLeaseGuard;
  isSharedTree?: boolean;
  artifactStore?: SwarmArtifactStore;
  mailbox?: SwarmIpcMailbox;
  worktreeCoordinator?: SwarmWorktreeCoordinator;
  isolation?: 'shared' | 'worktree';
  eventBus?: { publish(evt: { topic: string; source: string; workspaceId?: string; payload: Record<string, unknown> }): unknown };
  getBudgetCeiling?: () => UserBudgetCeiling;
  backgroundTaskManager?: BackgroundTaskManager;
  stopScopedProcesses?: (worktreePath: string) => Promise<void> | void;
  emitProgress: (message: string, meta?: Record<string, unknown>) => void;
  resolveAdapter: (provider: ProviderId, activeApiKeyId?: string | null) => Promise<{ adapter?: LLMProviderAdapter; apiKeyId: string | null; fallbackReason?: string }>;
  executeTool: (ctx: ToolExecContext, call: NormalizedToolCall) => Promise<{ output: string; diffText?: string; editedFile?: string }>;
}

/** Builds `spawnSubagent` and `subagentOps` hooks for `ToolExecContext`. */
export function buildSubAgentToolHooks(params: BuildSubAgentHooksParams): Pick<ToolExecContext, 'spawnSubagent' | 'subagentOps'> {
  const { ws, parentTarget, settings, sig, ckptId, batchId, fsWorkingDir, memoryWorkspaceDir, workspaceSettings, authorizeTool, scanner, skillsManager, mcpRegistry, emitProgress, resolveAdapter, executeTool } = params;
  const artifactStore = ws?.artifactStore ?? ws?.swarmArtifactStore ?? params.artifactStore;
  const mailbox = ws?.mailbox ?? ws?.swarmMailbox ?? params.mailbox;
  const worktreeCoordinator = ws?.worktreeCoordinator ?? ws?.swarmWorktreeCoordinator ?? params.worktreeCoordinator;
  const bgMgr = ws?.backgroundTaskManager ?? params.backgroundTaskManager;
  const stopScopedProcesses = params.stopScopedProcesses ?? (bgMgr ? (wtPath: string) => { stopScopedProcessesForPath(bgMgr, wtPath); } : undefined);
  const rt: SubAgentDelegationParams['rt'] = ws ? {
    workspaceDir: fsWorkingDir ?? ws.workspaceDir, memoryWorkspaceDir: memoryWorkspaceDir ?? ws.workspaceDir, turnsRepo: ws.turnsRepo, dagLifecycle: ws.dagLifecycle,
    dagRepo: ws.dagRepo, usageRepo: ws.usageRepo, provRepo: ws.provRepo, turnService: ws.turnService, backgroundTaskManager: bgMgr,
    scanner: ws.scanner ?? scanner, skillsManager: ws.skillsManager ?? skillsManager,
    mcpRegistry: ws.mcpRegistry ?? mcpRegistry, dlpFirewall: ws.dlpFirewall,
    tasksRepo: ws.tasksRepo ?? params.tasksRepo, fileLeaseGuard: ws.fileLeaseGuard ?? params.fileLeaseGuard,
    isSharedTree: ws.isSharedTree ?? params.isSharedTree, artifactStore, mailbox, worktreeCoordinator,
  } : (fsWorkingDir ? { workspaceDir: fsWorkingDir, memoryWorkspaceDir: memoryWorkspaceDir ?? fsWorkingDir, scanner, skillsManager, mcpRegistry } : null);

  const mgr = ws?.subagentManager ?? params.subagentManager;
  const spawnSubagent = async (a: Record<string, unknown>) => {
    const isQuickChat = parentTarget.mode === 'quick_chat';
    const isolation = isQuickChat ? 'shared' : (typeof a.isolation === 'string' && (a.isolation === 'shared' || a.isolation === 'worktree')) ? a.isolation : params.isolation;
    const background = Boolean(a.background);
    const fastPath = !background && isolation !== 'worktree';
    let budgetUsd = typeof a.budgetUsd === 'number' ? a.budgetUsd : undefined;
    let budgetTokens = typeof a.budgetTokens === 'number' ? a.budgetTokens : undefined;
    let maxSteps = typeof a.maxSteps === 'number' ? a.maxSteps : undefined;
    if (params.getBudgetCeiling) {
      const clamped = clampDelegationBudget({ budgetUsd, budgetTokens, maxSteps }, params.getBudgetCeiling());
      if (clamped.exhausted) return { ok: false, error: 'User budget ceiling is exhausted; cannot spawn sub-agent.' };
      budgetUsd = clamped.applied.budgetUsd ?? undefined;
      budgetTokens = clamped.applied.budgetTokens ?? undefined;
      maxSteps = clamped.applied.maxSteps;
    }
    const base = {
      task: String(a.task ?? ''),
      role: typeof a.role === 'string' ? a.role : undefined,
      targetFiles: Array.isArray(a.targetFiles) ? a.targetFiles.map(String) : undefined,
      thinkingLevel: typeof a.thinkingLevel === 'string' ? (a.thinkingLevel as ThinkingLevel) : undefined,
      workspaceSettings, authorizeTool, isolation, fastPath, ...(fastPath && params.turnId ? { parentTurnId: params.turnId } : {}),
      ...(budgetUsd !== undefined ? { budgetUsd } : {}),
      ...(budgetTokens !== undefined ? { budgetTokens } : {}),
      ...(maxSteps !== undefined ? { maxSteps } : {}),
      depth: 0, parentTarget, rt, settings, emitProgress, resolveAdapter, executeTool,
    };
    if (mgr) {
      return mgr.spawn({
        ...base, background, batchId: typeof a.batchId === 'string' ? a.batchId : batchId,
        parentSignal: sig, isolation, artifactStore, mailbox, worktreeCoordinator, eventBus: params.eventBus,
        ...(isolation === 'worktree' && stopScopedProcesses ? { stopScopedProcesses } : {}),
      });
    }
    return runSubAgentDelegation({ ...base, signal: sig, checkpointId: ckptId, isolation });
  };

  if (!mgr) return { spawnSubagent };
  const activeWsDir = ws?.workspaceDir ?? fsWorkingDir ?? '';
  return {
    spawnSubagent,
    subagentOps: {
      check: async (a) => mgr.check(typeof a.subagentId === 'string' ? a.subagentId : undefined, parentTarget.nodeId),
      cancel: async (a) => ({ ...(await mgr.cancel(String(a.subagentId ?? ''), { revert: Boolean(a.revert), workspaceDir: activeWsDir, provRepo: ws?.provRepo, projectId: ws?.projectId })) }),
      revert: async (a) => ({ ...(await mgr.revert(String(a.subagentId ?? ''), { workspaceDir: activeWsDir, provRepo: ws?.provRepo, projectId: ws?.projectId })) }),
    },
  };
}
