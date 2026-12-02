/**
 * @fileoverview Workspace SQLite WAL bootstrap, global registry wiring, live hardware
 * probe setup, runtime pool, event bus, and `DesktopIpcRouter` assembly (`F-11`).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { join, resolve } from 'node:path';
import type { ApiKeysRepository, MatrixDatabase } from '../../../../../packages/storage/src/index.ts';
import type { DlpSecretFirewall, VaultEnclave } from '../../../../../packages/security-vault/src/index.ts';
import { AgMemorySqliteReader, compileCognitiveHandoff, resolveAgMemoryStorePath, formatHandoffMarkdown } from '../../../../../packages/memory-bridge/src/index.ts';
import { DesktopIpcRouter } from '../../main/ipc-router.ts';
import type { HardwareDashboardPayload } from '../../ipc/ipc-contracts.ts';
import { buildReactFlowGraph } from '../../features/dag/dag-node-builders.ts';
import type { RepositoryProvenanceTreemap } from '../../features/provenance/provenance-treemap.vm.ts';
import { openGlobalRegistry } from './bootstrap-helpers.ts';
import { liveProxy, syncPooledWorkspace, toWorkspaceRunnerView } from './bootstrap-pool.helper.ts';
import {
  createFinOpsSummaryHandler, createHardwareSampler, createProvenanceHandlers,
  createUnloadLocalModelHandler, type ProvenanceBlamePayload,
} from './bootstrap-telemetry.helper.ts';
import { FsDialogService } from './fs-dialog-service.ts';
import { WorkspaceRuntime } from './workspace-runtime.ts';
import { WorkspaceRuntimePool } from './workspace-runtime-pool.ts';
import { ChatWorktreeService } from './chat-worktree-service.ts';
import type { GlobalRegistryService } from '../registry/global-registry-service.ts';
import { DaemonEventBus } from '../daemon/daemon-event-bus.ts';
import { McpDiagnosticsService } from '../customizations/mcp-diagnostics.helper.ts';
import { McpHttpSessionPool } from '../customizations/mcp-http-pool.helper.ts';
import { McpOAuthService } from '../customizations/mcp-oauth-service.ts';
import { McpSessionPool } from '../customizations/mcp-session-pool.helper.ts';
import { createWorkbenchIpcHandlers } from '../ipc/workbench-ipc-handlers.ts';
import { AgentTurnRunner } from '../turns/agent-turn-runner.ts';
import { FileLeaseGuard } from '../turns/file-lease-guard.ts';
import { ToolApprovalBroker } from '../turns/tool-approval-broker.ts';
import { TaskMutationTracker } from '../turns/turn-tasks-sync.helper.ts';

export type { ProvenanceBlamePayload };

/** Configuration options for bootstrapping the workspace control plane. */
export interface BootstrapWorkspaceOptions {
  workspaceDir?: string | null; dbPath?: string; masterPassphrase?: string;
  enableLiveHardware?: boolean; sampleHardware?: () => Promise<HardwareDashboardPayload>;
  globalDbPath?: string; mcpGlobalPath?: string; skillsGlobalDir?: string; rulesGlobalDir?: string; agMemoryDataDir?: string; fsDialog?: FsDialogService;
  seedDemo?: boolean;
}

/** Bootstrapped Matrix workspace control plane handle returned to server/CLI hosts. */
export interface BootstrappedControlPlane {
  workspaceDir: string; dbPath: string; projectId: string;
  db: MatrixDatabase; vaultDb: MatrixDatabase; keysRepo: ApiKeysRepository; globalRegistry: GlobalRegistryService;
  router: DesktopIpcRouter; turnRunner: AgentTurnRunner;
  pool: WorkspaceRuntimePool; eventBus: DaemonEventBus; approvalBroker: ToolApprovalBroker; worktreeService: ChatWorktreeService; mcpOAuth?: McpOAuthService;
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
  const initialDir = options.workspaceDir === null ? null : resolve(options.workspaceDir ?? process.cwd());
  const globalRegistry = openGlobalRegistry(options, initialDir);
  const eventBus = new DaemonEventBus();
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
      agMemoryDataDir: options.agMemoryDataDir, seedDemo: options.seedDemo,
      globalMcpPool, globalMcpHttpPool, mcpDiagnostics, mcpOAuth,
    },
    getActiveTurnCount: (wsId) => turnRunner?.getActiveTurnCount(wsId) ?? 0,
  });
  const unboundRuntime = new WorkspaceRuntime({
    ...options, workspaceDir: null, globalVault: globalRegistry.vault,
    globalMcpPool, globalMcpHttpPool, mcpDiagnostics, mcpOAuth,
    getGlobalSettings: () => globalRegistry.settings.getGlobalSettings(),
  });
  const resolveRuntime = (workspaceId?: string): WorkspaceRuntime => {
    const id = workspaceId?.trim() || workspaceScope.getStore()?.trim();
    if (id) {
      const hit = pool.get(id);
      if (hit) { pool.touch(id); return hit; }
      if (globalRegistry.getWorkspaceById(id)) {
        const opened = pool.open(id);
        void syncOpenedWorkspace(opened.runtime);
        return opened.runtime;
      }
      throw new Error(`Unknown workspaceId: ${id}`);
    }
    return pool.getDefault() ?? unboundRuntime;
  };
  const syncOpenedWorkspace = (rt: WorkspaceRuntime) => syncPooledWorkspace(rt, globalRegistry, options);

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
      getWorkspaceById: (wsId?: string) => toWorkspaceRunnerView(resolveRuntime(wsId), globalRegistry, wsId),
      getAllWorkspaces: () => pool.listOpen().map((w) => toWorkspaceRunnerView(pool.get(w.workspaceId)!, globalRegistry, w.workspaceId)).filter((v): v is NonNullable<typeof v> => Boolean(v)),
    });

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
      dagController: {
        getGraph: async (filter, workspaceId) => {
          const rt = resolveRuntime(workspaceId);
          if (!rt.hasWorkspace) return { projectId: '', nodes: [], edges: [] };
          const snap = rt.dagRepo.getWorkspaceGraph(rt.projectId);
          const memAdrs = rt.scanner.readMemoryAndDeadEnds().architectureNodes.slice(0, 8).map((m) => ({ id: m.id, title: m.title, slug: m.slug ?? m.id }));
          const hiddenSubIds = new Set(snap.nodes.filter((n) => n.id.startsWith('sub-') && n.status !== 'RUNNING').map((n) => n.id));
          const visNodes = hiddenSubIds.size ? snap.nodes.filter((n) => !hiddenSubIds.has(n.id)) : snap.nodes;
          const visEdges = hiddenSubIds.size ? snap.edges.filter((e) => !hiddenSubIds.has(e.sourceNodeId) && !hiddenSubIds.has(e.targetNodeId)) : snap.edges;
          const graph = buildReactFlowGraph({ projectId: rt.projectId, nodes: visNodes, edges: visEdges, usageRows: rt.usageRepo.listUsageByProject(rt.projectId), memoryAdrNodes: memAdrs });
          return rt.projectGraph.enrichFlowGraph(filter ? rt.dagActions.filterGraphForViewport(graph, filter) : graph);
        },
        hotSwapNodeModel: async (req) => {
          const rt = resolveRuntime(req.workspaceId), snap = rt.dagRepo.getWorkspaceGraph(rt.projectId), src = snap.nodes.find((n) => n.id === req.sourceNodeId);
          const dirtyFiles = rt.provRepo.listProjectSpans(rt.projectId).filter((s) => s.status === 'DIRTY').map((s) => s.filePath);
          const reader = new AgMemorySqliteReader(resolveAgMemoryStorePath(rt.workspaceDir, options.agMemoryDataDir) ?? join(rt.workspaceDir, '.ag-memory-mcp', 'memory.db'));
          const mem = (() => { try { return { architectureNodes: reader.getHydratedStatus(rt.workspaceDir).architectureNodes, ...reader.getFileMemories(dirtyFiles) }; } finally { reader.close(); } })();
          const handoffMarkdown = formatHandoffMarkdown(compileCognitiveHandoff({ activeGoal: src?.title ?? rt.workspaceDir, previousModelId: src?.activeModelId ?? 'unknown', nextModelId: req.nextModelId, handoffReason: req.reason, dirtyFiles, architectureNodes: mem.architectureNodes, fileMemories: mem.nodes, deadEnds: mem.deadEnds, nextMicroTask: req.nextMicroTask }));
          const res = await rt.dagActions.hotSwapNodeModel({ projectId: rt.projectId, sourceNodeId: req.sourceNodeId, nextProvider: req.nextProvider, nextModelId: req.nextModelId, nextApiKeyId: req.nextApiKeyId, reason: req.reason, handoffMarkdown });
          return { newNodeId: res.newNodeId, handoffMarkdown };
        },
        forkArena: async (req) => {
          const rt = resolveRuntime(req.workspaceId);
          return { forkedNodeIds: (await rt.dagActions.forkWorktreeArena({ projectId: rt.projectId, parentNodeId: req.parentNodeId, contenders: req.contenders })).forkedNodeIds };
        },
      },
      getFinOpsSummary: createFinOpsSummaryHandler(resolveRuntime, globalRegistry, () => pool.listOpen().map((w) => pool.get(w.workspaceId)).filter((r): r is WorkspaceRuntime => Boolean(r))),
      getHardwareTelemetry: sampleHardware,
      unloadLocalModel: createUnloadLocalModelHandler(resolveRuntime),
      workbench: createWorkbenchIpcHandlers({
        getRuntime: resolveRuntime, rebindWorkspace, globalRegistry, fsDialog, approvalBroker, taskMutationTracker, turnRunner,
        pool, worktreeService, syncOpenedWorkspace, runInWorkspaceScope: (wsId, fn) => workspaceScope.run(wsId, fn),
      }),
    });

    const provenance = createProvenanceHandlers(resolveRuntime);
    return {
      get workspaceDir() { return resolveRuntime().workspaceDir; }, get dbPath() { return resolveRuntime().dbPath; },
      get projectId() { return resolveRuntime().projectId; }, get db() { return resolveRuntime().db; },
      get vaultDb() { return globalRegistry.vault.vaultDb; }, get keysRepo() { return globalRegistry.vault.keysRepo; },
      globalRegistry, router, turnRunner, pool, eventBus, approvalBroker, worktreeService, mcpOAuth, resolveRuntime, rebindWorkspace, ...provenance,
      close: () => {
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
