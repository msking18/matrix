/**
 * @fileoverview Workspace SQLite WAL bootstrap, global registry wiring, live hardware
 * probe setup, and `DesktopIpcRouter` assembly for the Matrix local control plane (`F-11`).
 */
import { existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ApiKeysRepository, MatrixDatabase } from '../../../../../packages/storage/src/index.ts';
import type { DlpSecretFirewall, VaultEnclave } from '../../../../../packages/security-vault/src/index.ts';
import { AgMemorySqliteReader, compileCognitiveHandoff, ensureProjectMemoryInitialized, formatHandoffMarkdown, resolveAgMemoryStorePath } from '../../../../../packages/memory-bridge/src/index.ts';
import { DesktopIpcRouter } from '../../main/ipc-router.ts';
import type { HardwareDashboardPayload } from '../../ipc/ipc-contracts.ts';
import { buildReactFlowGraph } from '../../features/dag/dag-node-builders.ts';
import type { RepositoryProvenanceTreemap } from '../../features/provenance/provenance-treemap.vm.ts';
import { openGlobalRegistry } from './bootstrap-helpers.ts';
import { backfillNonFreeCloudUsage } from '../registry/pricing-recompute.helper.ts';
import {
  createFinOpsSummaryHandler, createHardwareSampler, createProvenanceHandlers,
  createUnloadLocalModelHandler, type ProvenanceBlamePayload,
} from './bootstrap-telemetry.helper.ts';
import { FsDialogService } from './fs-dialog-service.ts';
import { WorkspaceRuntime } from './workspace-runtime.ts';
import { createWorkbenchIpcHandlers } from '../ipc/workbench-ipc-handlers.ts';
import { AgentTurnRunner } from '../turns/agent-turn-runner.ts';
import { ToolApprovalBroker } from '../turns/tool-approval-broker.ts';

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
  db: MatrixDatabase; vaultDb: MatrixDatabase; keysRepo: ApiKeysRepository; router: DesktopIpcRouter; turnRunner: AgentTurnRunner;
  rebindWorkspace(dir: string, forcedDbPath?: string): Promise<void>;
  getProvenanceTreemap(): RepositoryProvenanceTreemap;
  getProvenanceBlame(filePath?: string): ProvenanceBlamePayload;
  close(): void;
}

function liveProxy<T extends object>(getTarget: () => T): T {
  return new Proxy({} as T, {
    get: (_t, prop) => { const target = getTarget(), val = Reflect.get(target, prop, target); return typeof val === 'function' ? val.bind(target) : val; },
  });
}

/**
 * Initializes `.matrix/matrix.db` via {@link WorkspaceRuntime}, global Launchpad state,
 * `AgentTurnRunner`, and `DesktopIpcRouter` for the Matrix local control plane.
 */
export async function bootstrapWorkspaceControlPlane(options: BootstrapWorkspaceOptions = {}): Promise<BootstrappedControlPlane> {
  const initialDir = options.workspaceDir === null ? null : resolve(options.workspaceDir ?? process.cwd());
  const globalRegistry = openGlobalRegistry(options, initialDir);
  const runtime = new WorkspaceRuntime({ ...options, workspaceDir: initialDir, globalVault: globalRegistry.vault, getGlobalSettings: () => globalRegistry.settings.getGlobalSettings() });
  const fsDialog = options.fsDialog ?? new FsDialogService();
  const syncOpenedWorkspace = async (dir: string): Promise<void> => {
    const ctx = await runtime.workspaceService.getContext();
    globalRegistry.syncWorkspaceOpened(ctx.workspaceDir, ctx.workspaceName, ctx.vcsKind);
    if (!options.seedDemo && existsSync(dir) && statSync(dir).isDirectory()) {
      try { ensureProjectMemoryInitialized(dir, { projectName: ctx.workspaceName, dataRoot: options.agMemoryDataDir }); }
      catch (err) { console.warn('[workspace-bootstrap] Non-fatal project memory init warning:', err instanceof Error ? err.message : String(err)); }
      backfillNonFreeCloudUsage(runtime, globalRegistry);
    }
  };
  try {
    if (runtime.hasWorkspace && initialDir) await syncOpenedWorkspace(initialDir);
    const sampleHardware = await createHardwareSampler(options);
    const approvalBroker = new ToolApprovalBroker();
    const turnRunner = new AgentTurnRunner({
      globalRegistry, getRuntime: () => runtime, approvalBroker,
      scanner: liveProxy(() => runtime.scanner), skillsManager: liveProxy(() => runtime.skillsManager),
      mcpRegistry: liveProxy(() => runtime.mcpRegistry), dlpFirewall: liveProxy(() => runtime.dlpFirewall),
      getActiveWorkspace: () => (!runtime.hasWorkspace ? null : {
        workspaceDir: runtime.workspaceDir, projectId: runtime.projectId,
        dagRepo: runtime.dagRepo, dagLifecycle: runtime.dagLifecycle, turnsRepo: runtime.turnsRepo, usageRepo: runtime.usageRepo, provRepo: runtime.provRepo,
        keysRepo: runtime.keysRepo, enclave: runtime.enclave, dlpFirewall: runtime.dlpFirewall, turnService: runtime.turnService,
        scanner: runtime.scanner, skillsManager: runtime.skillsManager, mcpRegistry: runtime.mcpRegistry, subagentManager: runtime.subagentManager,
        backgroundTaskManager: runtime.backgroundTaskManager,
        workspaceSettingsStore: runtime.workspaceSettingsStore, getWorkspaceSettings: () => runtime.workspaceSettingsStore.getSettings(),
        getSettings: () => runtime.workspaceService.getSettings(), isTemporaryNode: (id: string) => runtime.projectGraph.isTemporaryNode(id),
        getHandoffUpdatedAt: (id: string) => runtime.projectGraph.getNodeOverlay(id).handoffUpdatedAt,
      }),
    });

    const rebindWorkspace = async (nextDir: string, forcedDbPath?: string): Promise<void> => {
      const targetDir = resolve(nextDir);
      if (!runtime.hasWorkspace || targetDir !== runtime.workspaceDir || forcedDbPath) { turnRunner.abortAll(); runtime.rebind(targetDir, forcedDbPath); }
      await syncOpenedWorkspace(targetDir);
    };

    const router = new DesktopIpcRouter({
      enclave: liveProxy<VaultEnclave>(() => runtime.enclave),
      dlpFirewall: liveProxy<DlpSecretFirewall>(() => runtime.dlpFirewall),
      keyStore: { upsertKey: (r) => runtime.keysRepo.upsertKey(r), listKeys: () => runtime.keysRepo.listKeys() },
      dagController: {
        getGraph: async (filter) => {
          if (!runtime.hasWorkspace) return { projectId: '', nodes: [], edges: [] };
          const snap = runtime.dagRepo.getWorkspaceGraph(runtime.projectId);
          const memAdrs = runtime.scanner.readMemoryAndDeadEnds().architectureNodes.slice(0, 8).map((m) => ({ id: m.id, title: m.title, slug: m.slug ?? m.id }));
          const hiddenSubIds = new Set(snap.nodes.filter((n) => n.id.startsWith('sub-') && n.status !== 'RUNNING').map((n) => n.id));
          const visNodes = hiddenSubIds.size ? snap.nodes.filter((n) => !hiddenSubIds.has(n.id)) : snap.nodes;
          const visEdges = hiddenSubIds.size ? snap.edges.filter((e) => !hiddenSubIds.has(e.sourceNodeId) && !hiddenSubIds.has(e.targetNodeId)) : snap.edges;
          const graph = buildReactFlowGraph({ projectId: runtime.projectId, nodes: visNodes, edges: visEdges, usageRows: runtime.usageRepo.listUsageByProject(runtime.projectId), memoryAdrNodes: memAdrs });
          return runtime.projectGraph.enrichFlowGraph(filter ? runtime.dagActions.filterGraphForViewport(graph, filter) : graph);
        },
        hotSwapNodeModel: async (req) => {
          const snap = runtime.dagRepo.getWorkspaceGraph(runtime.projectId), src = snap.nodes.find((n) => n.id === req.sourceNodeId);
          const dirtyFiles = runtime.provRepo.listProjectSpans(runtime.projectId).filter((s) => s.status === 'DIRTY').map((s) => s.filePath);
          const reader = new AgMemorySqliteReader(resolveAgMemoryStorePath(runtime.workspaceDir, options.agMemoryDataDir) ?? join(runtime.workspaceDir, '.ag-memory-mcp', 'memory.db'));
          const mem = (() => { try { return { architectureNodes: reader.getHydratedStatus(runtime.workspaceDir).architectureNodes, ...reader.getFileMemories(dirtyFiles) }; } finally { reader.close(); } })();
          const handoffMarkdown = formatHandoffMarkdown(compileCognitiveHandoff({ activeGoal: src?.title ?? runtime.workspaceDir, previousModelId: src?.activeModelId ?? 'unknown', nextModelId: req.nextModelId, handoffReason: req.reason, dirtyFiles, architectureNodes: mem.architectureNodes, fileMemories: mem.nodes, deadEnds: mem.deadEnds, nextMicroTask: req.nextMicroTask }));
          const res = await runtime.dagActions.hotSwapNodeModel({ projectId: runtime.projectId, sourceNodeId: req.sourceNodeId, nextProvider: req.nextProvider, nextModelId: req.nextModelId, nextApiKeyId: req.nextApiKeyId, reason: req.reason, handoffMarkdown });
          return { newNodeId: res.newNodeId, handoffMarkdown };
        },
        forkArena: async (req) => ({ forkedNodeIds: (await runtime.dagActions.forkWorktreeArena({ projectId: runtime.projectId, parentNodeId: req.parentNodeId, contenders: req.contenders })).forkedNodeIds }),
      },
      getFinOpsSummary: createFinOpsSummaryHandler(runtime, globalRegistry),
      getHardwareTelemetry: sampleHardware,
      unloadLocalModel: createUnloadLocalModelHandler(runtime),
      workbench: createWorkbenchIpcHandlers({ getRuntime: () => runtime, rebindWorkspace, globalRegistry, fsDialog, approvalBroker, turnRunner }),
    });

    const provenance = createProvenanceHandlers(runtime);
    return {
      get workspaceDir() { return runtime.workspaceDir; }, get dbPath() { return runtime.dbPath; },
      get projectId() { return runtime.projectId; },
      get db() { return runtime.db; }, get vaultDb() { return globalRegistry.vault.vaultDb; },
      get keysRepo() { return globalRegistry.vault.keysRepo; },
      router, turnRunner, rebindWorkspace, ...provenance,
      close: () => { try { turnRunner.abortAll(); } finally { try { runtime.close(); } finally { globalRegistry.close(); } } },
    };
  } catch (err) { try { runtime.close(); } finally { globalRegistry.close(); } throw err; }
}
