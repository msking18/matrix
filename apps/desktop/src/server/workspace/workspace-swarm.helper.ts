/**
 * @fileoverview Initializes per-workspace Swarm persistence, IPC mailbox,
 * artifact store, worktree coordinator, and orchestrator services.
 */
import type { DlpSecretFirewall, VaultEnclave } from '../../../../../packages/security-vault/src/index.ts';
import {
  type ApiKeysRepository, type MatrixDatabase, type ProvenanceRepository,
  SwarmRepository, type WorkspaceTasksRepository,
} from '../../../../../packages/storage/src/index.ts';
import type { CustomizationsScanner } from '../customizations/customizations-scanner.ts';
import type { McpRegistryService } from '../customizations/mcp-registry-service.ts';
import type { SkillsManagerService } from '../customizations/skills-manager-service.ts';
import { DaemonEventBus } from '../daemon/daemon-event-bus.ts';
import type { MatrixSettings } from '../registry/global-settings-store.ts';
import { SwarmArtifactStore } from '../swarm/swarm-artifact-store.ts';
import { SwarmIpcMailbox } from '../swarm/swarm-ipc-mailbox.ts';
import { SwarmOrchestrator } from '../swarm/swarm-orchestrator.ts';
import { SwarmWorktreeCoordinator } from '../swarm/swarm-worktree-coordinator.ts';
import { executeAgentTool } from '../turns/tools/agent-tools-executor.ts';
import { stopScopedProcessesForPath, type BackgroundTaskManager } from '../turns/runtime/background-task-manager.ts';
import type { FileLeaseGuard } from '../turns/guards/file-lease-guard.ts';
import type { ToolApprovalBroker } from '../turns/guards/tool-approval-broker.ts';
import { createToolAuthorizer, resolveRunnerAdapter } from '../turns/turn-runner-helpers.ts';
import type { WorkspaceSettingsStore } from './workspace-settings-store.ts';

export type { SwarmRepository, SwarmArtifactStore, SwarmIpcMailbox, SwarmWorktreeCoordinator, SwarmOrchestrator };

export interface WorkspaceSwarmServices {
  swarmRepo: SwarmRepository;
  swarmArtifactStore: SwarmArtifactStore;
  swarmMailbox: SwarmIpcMailbox;
  swarmWorktreeCoordinator: SwarmWorktreeCoordinator;
  swarmOrchestrator: SwarmOrchestrator;
}

/** Creates and wires all swarm orchestration services for an opened workspace. */
export function createWorkspaceSwarmServices(params: {
  db: MatrixDatabase;
  projectId: string;
  workspaceDir: string;
  workspaceId?: string;
  tasksRepo: WorkspaceTasksRepository;
  provRepo: ProvenanceRepository;
  dlpFirewall: DlpSecretFirewall;
  keysRepo: ApiKeysRepository;
  enclave: VaultEnclave;
  scanner: CustomizationsScanner;
  skillsManager: SkillsManagerService;
  mcpRegistry: McpRegistryService;
  backgroundTaskManager: BackgroundTaskManager;
  fileLeaseGuard?: FileLeaseGuard;
  approvalBroker?: ToolApprovalBroker;
  workspaceSettingsStore: WorkspaceSettingsStore;
  getGlobalSettings?: () => MatrixSettings;
  eventBus?: DaemonEventBus;
}): WorkspaceSwarmServices {
  const eventBus = params.eventBus ?? new DaemonEventBus();
  const swarmRepo = new SwarmRepository(params.db);
  const swarmArtifactStore = new SwarmArtifactStore(swarmRepo, params.dlpFirewall);
  const swarmMailbox = new SwarmIpcMailbox({
    swarmRepo,
    tasksRepo: params.tasksRepo,
    eventBus,
    firewall: params.dlpFirewall,
  });
  const swarmWorktreeCoordinator = new SwarmWorktreeCoordinator();
  const swarmOrchestrator = new SwarmOrchestrator({
    projectId: params.projectId,
    workspaceDir: params.workspaceDir,
    workspaceId: params.workspaceId,
    defaultProvider: params.getGlobalSettings?.().orchestration?.subAgent?.provider,
    defaultModelId: params.getGlobalSettings?.().orchestration?.subAgent?.modelId,
    defaultApiKeyId: params.getGlobalSettings?.().orchestration?.subAgent?.apiKeyId ?? null,
    defaultMaxOutputTokens: (params.getGlobalSettings?.()?.maxOutputTokens ?? 0) > 0 ? params.getGlobalSettings?.()?.maxOutputTokens : 16384,
    getDefaultSwarmBudgetTokens: () => params.getGlobalSettings?.()?.orchestration?.defaultSwarmBudgetTokens ?? null,
    swarmRepo,
    tasksRepo: params.tasksRepo,
    provRepo: params.provRepo,
    artifactStore: swarmArtifactStore,
    mailbox: swarmMailbox,
    worktreeCoordinator: swarmWorktreeCoordinator,
    fileLeaseGuard: params.fileLeaseGuard,
    stopScopedProcesses: (worktreePath) => { stopScopedProcessesForPath(params.backgroundTaskManager, worktreePath); },
    eventBus,
    resolveAdapter: (provider, activeApiKeyId) => resolveRunnerAdapter({
      provider,
      keysRepo: params.keysRepo,
      enclave: params.enclave,
      localRuntimeUrls: params.getGlobalSettings?.()?.localRuntimeUrls,
      activeApiKeyId: activeApiKeyId ?? (params.getGlobalSettings?.()?.orchestration?.subAgent?.provider === provider ? params.getGlobalSettings?.()?.orchestration?.subAgent?.apiKeyId : undefined),
    }),
    executeTool: (ctx, call) => {
      const liveWsSettings = params.workspaceSettingsStore.getSettings();
      const globalSettings = params.getGlobalSettings?.();
      const authorizeTool = ctx.authorizeTool ?? (params.approvalBroker
        ? createToolAuthorizer({
          runId: ctx.runId || 'swarm',
          nodeId: ctx.swarmParentNodeId || ctx.nodeId || 'swarm',
          workspaceId: ctx.workspaceId ?? params.workspaceId,
          workspaceDir: ctx.workspaceDir,
          workspaceSettings: liveWsSettings,
          getWorkspaceSettings: () => params.workspaceSettingsStore.getSettings(),
          approvalBroker: params.approvalBroker,
          signal: ctx.signal ?? new AbortController().signal,
          emitStatus: (payload) => eventBus.publish({
            topic: 'swarm.updated',
            source: 'swarm-worker',
            ...(params.workspaceId ? { workspaceId: params.workspaceId } : {}),
            payload: { swarmId: ctx.swarmId, workerId: ctx.agentId, ...payload },
          }),
        })
        : undefined);
      return executeAgentTool({
        ...ctx,
        workspaceId: ctx.workspaceId ?? params.workspaceId,
        fileLeaseGuard: ctx.fileLeaseGuard ?? params.fileLeaseGuard,
        dlpFirewall: ctx.dlpFirewall ?? params.dlpFirewall,
        scanner: ctx.scanner ?? params.scanner,
        skillsManager: ctx.skillsManager ?? params.skillsManager,
        mcpRegistry: ctx.mcpRegistry ?? params.mcpRegistry,
        backgroundTaskManager: ctx.backgroundTaskManager ?? params.backgroundTaskManager,
        workspaceSettings: ctx.workspaceSettings ?? liveWsSettings,
        getWorkspaceSettings: ctx.getWorkspaceSettings ?? (() => params.workspaceSettingsStore.getSettings()),
        ...(authorizeTool ? { authorizeTool } : {}),
        ...(globalSettings?.sandboxMode ? { sandboxMode: globalSettings.sandboxMode } : {}),
        ...(globalSettings?.sandboxContainerImage ? { sandboxContainerImage: globalSettings.sandboxContainerImage } : {}),
      }, call);
    },
  });

  return { swarmRepo, swarmArtifactStore, swarmMailbox, swarmWorktreeCoordinator, swarmOrchestrator };
}
