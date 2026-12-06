/**
 * @fileoverview Helper utilities for wiring `WorkspaceRuntimePool`, `ActiveWorkspaceRunnerView`,
 * and workspace initialization inside `workspace-bootstrap`.
 */
import { existsSync, statSync } from 'node:fs';
import { ensureProjectMemoryInitialized } from '../../../../../packages/memory-bridge/src/index.ts';
import type { GlobalRegistryService } from '../registry/global-registry-service.ts';
import { backfillNonFreeCloudUsage } from '../registry/pricing-recompute.helper.ts';
import type { ActiveWorkspaceRunnerView } from '../turns/agent-turn-runner.ts';
import type { WorkspaceRuntime } from './workspace-runtime.ts';

/** Creates a dynamic property-forwarding proxy around a live target resolver. */
export function liveProxy<T extends object>(getTarget: () => T): T {
  return new Proxy({} as T, {
    get: (_t, prop) => {
      const target = getTarget();
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
}

/** Projects a bound {@link WorkspaceRuntime} onto an {@link ActiveWorkspaceRunnerView}. */
export function toWorkspaceRunnerView(
  rt: WorkspaceRuntime,
  globalRegistry: GlobalRegistryService,
  explicitWorkspaceId?: string,
): ActiveWorkspaceRunnerView | null {
  if (!rt.hasWorkspace) return null;
  const workspaceId = explicitWorkspaceId?.trim() || globalRegistry.resolveWorkspaceId(rt.workspaceDir) || undefined;
  return {
    workspaceId,
    workspaceDir: rt.workspaceDir,
    projectId: rt.projectId,
    dagRepo: rt.dagRepo,
    dagLifecycle: rt.dagLifecycle,
    turnsRepo: rt.turnsRepo,
    tasksRepo: rt.tasksRepo,
    usageRepo: rt.usageRepo,
    provRepo: rt.provRepo,
    keysRepo: rt.keysRepo,
    enclave: rt.enclave,
    dlpFirewall: rt.dlpFirewall,
    turnService: rt.turnService,
    scanner: rt.scanner,
    skillsManager: rt.skillsManager,
    mcpRegistry: rt.mcpRegistry,
    subagentManager: rt.subagentManager,
    backgroundTaskManager: rt.backgroundTaskManager,
    swarmOrchestrator: rt.swarmOrchestrator,
    swarmMailbox: rt.swarmMailbox,
    swarmArtifactStore: rt.swarmArtifactStore,
    swarmWorktreeCoordinator: rt.swarmWorktreeCoordinator,
    getWorkspaceSettings: () => rt.workspaceSettingsStore.getSettings(),
    getSettings: () => rt.workspaceService.getSettings(),
    isTemporaryNode: (id: string) => rt.projectGraph.isTemporaryNode(id),
    getHandoffUpdatedAt: (id: string) => rt.projectGraph.getNodeOverlay(id).handoffUpdatedAt,
  };
}

const syncedRuntimes = new WeakSet<WorkspaceRuntime>();

/** Synchronizes global registry metadata, `.ag-memory-mcp`, and cloud pricing backfill once per runtime open. */
export async function syncPooledWorkspace(
  rt: WorkspaceRuntime,
  globalRegistry: GlobalRegistryService,
  opts: { seedDemo?: boolean; agMemoryDataDir?: string },
): Promise<void> {
  if (!rt.hasWorkspace || syncedRuntimes.has(rt)) return;
  syncedRuntimes.add(rt);
  const ctx = await rt.workspaceService.getContext();
  globalRegistry.syncWorkspaceOpened(ctx.workspaceDir, ctx.workspaceName, ctx.vcsKind);
  if (!opts.seedDemo && existsSync(rt.workspaceDir) && statSync(rt.workspaceDir).isDirectory()) {
    try {
      ensureProjectMemoryInitialized(rt.workspaceDir, { projectName: ctx.workspaceName, dataRoot: opts.agMemoryDataDir });
    } catch (err) {
      console.warn('[workspace-bootstrap] Non-fatal project memory init warning:', err instanceof Error ? err.message : String(err));
    }
    backfillNonFreeCloudUsage(rt, globalRegistry);
  }
}
