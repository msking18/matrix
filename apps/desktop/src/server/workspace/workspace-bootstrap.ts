/**
 * @fileoverview Workspace SQLite WAL bootstrap, global registry wiring, live hardware
 * probe setup, runtime pool, event bus, and `DesktopIpcRouter` assembly (`F-11`).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { resolve } from 'node:path';
import type { ApiKeysRepository, MatrixDatabase } from '../../../../../packages/storage/src/index.ts';
import type { DlpSecretFirewall, VaultEnclave } from '../../../../../packages/security-vault/src/index.ts';
import { DesktopIpcRouter } from '../../main/ipc-router.ts';
import type { HardwareDashboardPayload } from '../../ipc/ipc-contracts.ts';
import type { RepositoryProvenanceTreemap } from '../../features/provenance/provenance-treemap.vm.ts';
import { createBootstrapDagController } from './bootstrap-dag.helper.ts';
import { openGlobalRegistry } from './bootstrap-helpers.ts';
import { liveProxy, syncPooledWorkspace, toWorkspaceRunnerView, wireAutomationRunner } from './bootstrap-pool.helper.ts';
import {
  createFinOpsSummaryHandler, createHardwareSampler, createProvenanceHandlers,
  createUnloadLocalModelHandler, type ProvenanceBlamePayload,
} from './bootstrap-telemetry.helper.ts';
import { FsDialogService } from './fs-dialog-service.ts';
import { WorkspaceRuntime } from './workspace-runtime.ts';
import { WorkspaceRuntimePool } from './workspace-runtime-pool.ts';
import { ChatWorktreeService } from './chat-worktree-service.ts';
import { cleanupRegisteredProjectCheckpoints } from './checkpoint-cleanup.helper.ts';
import type { GlobalRegistryService } from '../registry/global-registry-service.ts';
import { ReleaseNotifierService } from '../registry/release-notifier.service.ts';
import { DaemonEventBus } from '../daemon/daemon-event-bus.ts';
import { NotificationService } from '../notifications/notification-service.ts';
import { WebhookDispatcher } from '../api/webhook-dispatcher.ts';
import { PluginManagerService } from '../plugins/plugin-manager-service.ts';
import { PluginProcessHost } from '../plugins/plugin-process-host.ts';
import { PluginHookEngine } from '../plugins/plugin-hook-engine.ts';
import { DaemonCronScheduler } from '../automations/daemon-cron-scheduler.ts';
import { McpDiagnosticsService } from '../customizations/mcp-diagnostics.helper.ts';
import { McpHttpSessionPool } from '../customizations/mcp-http-pool.helper.ts';
import { McpOAuthService } from '../customizations/mcp-oauth-service.ts';
import { McpSessionPool } from '../customizations/mcp-session-pool.helper.ts';
import { createWorkbenchIpcHandlers } from '../ipc/workbench-ipc-handlers.ts';
import { AgentTurnRunner } from '../turns/agent-turn-runner.ts';
import { FileLeaseGuard } from '../turns/guards/file-lease-guard.ts';
import { ToolApprovalBroker } from '../turns/guards/tool-approval-broker.ts';
import { TaskMutationTracker } from '../turns/runtime/turn-tasks-sync.helper.ts';

export type { ProvenanceBlamePayload };

/** Configuration options for bootstrapping the workspace control plane. */
export interface BootstrapWorkspaceOptions {
  workspaceDir?: string | null; dbPath?: string; masterPassphrase?: string;
  enableLiveHardware?: boolean; sampleHardware?: () => Promise<HardwareDashboardPayload>;
  globalDbPath?: string; mcpGlobalPath?: string; skillsGlobalDir?: string; rulesGlobalDir?: string; agMemoryDataDir?: string; pluginsGlobalDir?: string; fsDialog?: FsDialogService;
  seedDemo?: boolean;
}

/** Bootstrapped Matrix workspace control plane handle returned to server/CLI hosts. */
export interface BootstrappedControlPlane {
  workspaceDir: string; dbPath: string; projectId: string;
  db: MatrixDatabase; vaultDb: MatrixDatabase; keysRepo: ApiKeysRepository; globalRegistry: GlobalRegistryService;
  router: DesktopIpcRouter; turnRunner: AgentTurnRunner;
  pool: WorkspaceRuntimePool; eventBus: DaemonEventBus; webhookDispatcher: WebhookDispatcher; pluginManager: PluginManagerService; pluginHost: PluginProcessHost; pluginHookEngine: PluginHookEngine; cronScheduler: DaemonCronScheduler; approvalBroker: ToolApprovalBroker; taskMutationTracker: TaskMutationTracker; worktreeService: ChatWorktreeService; releaseNotifier: ReleaseNotifierService; mcpOAuth?: McpOAuthService;
  resolveRuntime(workspaceId?: string): WorkspaceRuntime;
  rebindWorkspace(dir: string, forcedDbPath?: string): Promise<void>;
  getProvenanceTreemap(workspaceId?: string): RepositoryProvenanceTreemap;
  getProvenanceBlame(filePath?: string, workspaceId?: string): ProvenanceBlamePayload;
  close(): void;
}

/**
 * Initializes the pooled workspace runtime, global Launchpad state, `DaemonEventBus`,
 * `ToolApprovalBroker`, `AgentTurnRunner`, and `DesktopIpcRouter`.
 */
export async function bootstrapWorkspaceControlPlane(options: BootstrapWorkspaceOptions = {}): Promise<BootstrappedControlPlane> {
  const isProd = process.env.NODE_ENV === 'production' || process.env.MATRIX_ENV === 'production';
  const effectiveSeedDemo = isProd ? false : options.seedDemo;
  const initialDir = options.workspaceDir === null ? null : resolve(options.workspaceDir ?? process.cwd());
  const globalRegistry = openGlobalRegistry({ ...options, seedDemo: effectiveSeedDemo }, initialDir);
  const releaseNotifier = new ReleaseNotifierService({ rawDb: globalRegistry.rawDb, getSettings: () => globalRegistry.settings.getGlobalSettings() });
  const eventBus = new DaemonEventBus();
  const notificationService = new NotificationService({ store: globalRegistry.notifications, eventBus });
  notificationService.start();
  const webhookDispatcher = new WebhookDispatcher(eventBus, globalRegistry.webhooks);
  const pluginManager = new PluginManagerService({ pluginsStore: globalRegistry.plugins, globalPluginsDir: options.pluginsGlobalDir });
  const pluginHost = new PluginProcessHost({ apiTokensStore: globalRegistry.apiTokens, pluginsStore: globalRegistry.plugins });
  const pluginHookEngine = new PluginHookEngine({ pluginManager, processHost: pluginHost, dlpFirewall: globalRegistry.vault.dlpFirewall });
  pluginHookEngine.attachEventBus(eventBus);
  const cronScheduler = new DaemonCronScheduler({
    inboxStore: globalRegistry.automationInbox,
    eventBus,
    executeSchedule: async (sched) => resolveRuntime(sched.workspaceId).automations.invokeWorkflow(sched.workflowId, { nodeId: 'cron-scheduler', isUnattended: true }),
  });
  const approvalBroker = new ToolApprovalBroker(eventBus);
  const fileLeaseGuard = new FileLeaseGuard(approvalBroker, eventBus);
  const taskMutationTracker = new TaskMutationTracker();
  const worktreeService = new ChatWorktreeService();
  const mcpDiagnostics = new McpDiagnosticsService({ eventBus, dlpFirewall: globalRegistry.vault.dlpFirewall });
  const mcpOAuth = new McpOAuthService({ globalVault: globalRegistry.vault, diagnostics: mcpDiagnostics });
  const globalMcpPool = new McpSessionPool(undefined, { poolKey: 'global', diagnostics: mcpDiagnostics });
  const globalMcpHttpPool = new McpHttpSessionPool({ diagnostics: mcpDiagnostics });
  const workspaceScope = new AsyncLocalStorage<string | undefined>();
  const fsDialog = options.fsDialog ?? new FsDialogService();
  let turnRunner!: AgentTurnRunner;
  const pool = new WorkspaceRuntimePool({
    globalRegistry, eventBus,
    runtimeOptions: {
      masterPassphrase: options.masterPassphrase, mcpGlobalPath: options.mcpGlobalPath,
      skillsGlobalDir: options.skillsGlobalDir, rulesGlobalDir: options.rulesGlobalDir,
      agMemoryDataDir: options.agMemoryDataDir, seedDemo: effectiveSeedDemo, globalDbPath: globalRegistry.dbPath,
      globalMcpPool, globalMcpHttpPool, mcpDiagnostics, mcpOAuth, fileLeaseGuard, approvalBroker, pluginManager,
    },
    getActiveTurnCount: (wsId) => turnRunner?.getActiveTurnCount(wsId) ?? 0,
  });
  const unboundRuntime = new WorkspaceRuntime({
    ...options, workspaceDir: null, globalDbPath: globalRegistry.dbPath, globalVault: globalRegistry.vault,
    globalMcpPool, globalMcpHttpPool, mcpDiagnostics, mcpOAuth, fileLeaseGuard, approvalBroker, pluginManager, eventBus,
    getGlobalSettings: () => globalRegistry.settings.getGlobalSettings(),
  });
  const resolveRuntime = (workspaceId?: string): WorkspaceRuntime => {
    const id = workspaceId?.trim() || workspaceScope.getStore()?.trim();
    if (id && id !== 'global') {
      const hit = pool.get(id);
      if (hit) { pool.touch(id); return hit; }
      if (globalRegistry.getWorkspaceById(id)) {
        const opened = pool.open(id);
        void syncOpenedWorkspace(opened.runtime).catch((err) => { console.error('[workspace-bootstrap] syncOpenedWorkspace failed:', err); });
        return opened.runtime;
      }
      throw new Error(`Unknown workspaceId: ${id}`);
    }
    return pool.getDefault() ?? unboundRuntime;
  };
    const syncOpenedWorkspace = (rt: WorkspaceRuntime) => {
      wireAutomationRunner(rt, globalRegistry, () => turnRunner, worktreeService);
      return syncPooledWorkspace(rt, globalRegistry, options);
    };

  try {
    if (initialDir) {
      const opened = pool.open(initialDir, options.dbPath);
      await syncOpenedWorkspace(opened.runtime);
    }
    const sampleHardware = await createHardwareSampler(options);
    turnRunner = new AgentTurnRunner({
      globalRegistry, eventBus, approvalBroker, fileLeaseGuard, taskMutationTracker,
      scanner: liveProxy(() => resolveRuntime().scanner),
      skillsManager: liveProxy(() => resolveRuntime().skillsManager),
      mcpRegistry: liveProxy(() => resolveRuntime().mcpRegistry),
      dlpFirewall: liveProxy(() => resolveRuntime().dlpFirewall),
      getActiveWorkspace: () => toWorkspaceRunnerView(resolveRuntime(), globalRegistry),
      getSubagentManager: () => resolveRuntime().subagentManager,
      getBackgroundTaskManager: () => resolveRuntime().backgroundTaskManager,
      getWorkspaceById: (wsId?: string) => toWorkspaceRunnerView(resolveRuntime(wsId), globalRegistry, wsId),
      getAllWorkspaces: () => pool.listOpen().map((w) => toWorkspaceRunnerView(pool.get(w.workspaceId)!, globalRegistry, w.workspaceId)).filter((v): v is NonNullable<typeof v> => Boolean(v)),
    });
    wireAutomationRunner(unboundRuntime, globalRegistry, () => turnRunner, worktreeService);

    const rebindWorkspace = async (nextDir: string, forcedDbPath?: string): Promise<void> => {
      const targetDir = resolve(nextDir);
      const opened = pool.open(targetDir, forcedDbPath);
      if (forcedDbPath && opened.runtime.dbPath !== resolve(forcedDbPath)) opened.runtime.rebind(targetDir, forcedDbPath);
      await syncOpenedWorkspace(opened.runtime);
    };

    const router = new DesktopIpcRouter({
      enclave: liveProxy<VaultEnclave>(() => resolveRuntime().enclave),
      dlpFirewall: liveProxy<DlpSecretFirewall>(() => resolveRuntime().dlpFirewall),
      keyStore: { upsertKey: (r) => resolveRuntime().keysRepo.upsertKey(r), listKeys: () => resolveRuntime().keysRepo.listKeys() },
      dagController: createBootstrapDagController(resolveRuntime, options.agMemoryDataDir, { worktreeService, turnRunner }),
      getFinOpsSummary: createFinOpsSummaryHandler(resolveRuntime, globalRegistry, () => pool.listOpen().map((w) => pool.get(w.workspaceId)).filter((r): r is WorkspaceRuntime => Boolean(r))),
      getHardwareTelemetry: sampleHardware,
      unloadLocalModel: createUnloadLocalModelHandler(resolveRuntime),
      workbench: createWorkbenchIpcHandlers({
        getRuntime: resolveRuntime, rebindWorkspace, globalRegistry, fsDialog, approvalBroker, taskMutationTracker, eventBus, turnRunner,
        pool, worktreeService, syncOpenedWorkspace, pluginManager, pluginHost, releaseNotifier, runInWorkspaceScope: (wsId, fn) => workspaceScope.run(wsId, fn),
      }),
    });

    const provenance = createProvenanceHandlers(resolveRuntime);
    let closed = false;
    let bootCleanupTimer: ReturnType<typeof setImmediate> | null = null;
    if (globalRegistry.settings.getGlobalSettings().checkpointCleanupMode === 'auto') {
      bootCleanupTimer = setImmediate(() => {
        if (closed) return;
        try {
          cleanupRegisteredProjectCheckpoints(globalRegistry, { workspaceDirs: initialDir ? [initialDir] : [] });
        } catch { /* best-effort boot checkpoint cleanup */ }
      });
    }
    return {
      get workspaceDir() { return resolveRuntime().workspaceDir; }, get dbPath() { return resolveRuntime().dbPath; },
      get projectId() { return resolveRuntime().projectId; }, get db() { return resolveRuntime().db; },
      get vaultDb() { return globalRegistry.vault.vaultDb; }, get keysRepo() { return globalRegistry.vault.keysRepo; },
      globalRegistry, router, turnRunner, pool, eventBus, webhookDispatcher, pluginManager, pluginHost, pluginHookEngine, cronScheduler, approvalBroker, taskMutationTracker, worktreeService, releaseNotifier, mcpOAuth, resolveRuntime, rebindWorkspace, ...provenance,
      close: () => {
        closed = true;
        if (bootCleanupTimer) clearImmediate(bootCleanupTimer);
        notificationService.dispose();
        cronScheduler.stop();
        pluginHookEngine.dispose();
        void pluginHost.stopAll();
        webhookDispatcher.dispose();
        try { turnRunner.abortAll(); } finally {
          try { pool.closeAll(); } finally {
            try { unboundRuntime.close(); } finally {
              try { globalMcpPool.shutdown(); void globalMcpHttpPool.dispose(); } finally { globalRegistry.close(); }
            }
          }
        }
      },
    };
  } catch (err) {
    try { pool.closeAll(); } finally {
      try { unboundRuntime.close(); } finally {
        try { globalMcpPool.shutdown(); void globalMcpHttpPool.dispose(); } finally { globalRegistry.close(); }
      }
    }
    throw err;
  }
}
