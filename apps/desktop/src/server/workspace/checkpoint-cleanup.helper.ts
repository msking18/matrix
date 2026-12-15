/**
 * @fileoverview Cross-project checkpoint retention pruning & CAS garbage collection helper.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pruneWorkspaceCheckpoints, type WorkspaceCheckpointPruneResult } from '../../../../../packages/sandbox/src/index.ts';
import type { GlobalRegistryService } from '../registry/global-registry-service.ts';
import type { MatrixSettings } from '../registry/matrix-settings.helper.ts';

/** Aggregated result of pruning checkpoints across one or more registered Matrix workspaces. */
export interface CrossProjectCheckpointCleanupResult {
  scannedWorkspaces: number;
  cleanedWorkspaces: number;
  removedCheckpoints: number;
  removedObjects: number;
  reclaimedBytes: number;
  perWorkspace: WorkspaceCheckpointPruneResult[];
}

/** Resolves the effective `checkpointRetentionCount` for `workspaceDir` (`projectOverrides` > `globalSettings`). */
export function resolveWorkspaceRetentionCount(workspaceDir: string, globalSettings: MatrixSettings): number {
  const fallback = Math.max(0, Math.min(1000, Math.round(globalSettings.checkpointRetentionCount ?? 50)));
  const settingsPath = join(resolve(workspaceDir), '.matrix', 'settings.json');
  if (!existsSync(settingsPath)) return fallback;
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8')) as {
      projectOverrides?: Record<string, unknown>;
      settings?: Record<string, unknown>;
    };
    const rawOv = parsed.projectOverrides ?? parsed.settings;
    const val = rawOv?.checkpointRetentionCount;
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0 && val <= 1000) {
      return Math.round(val);
    }
  } catch { /* ignore malformed per-project settings */ }
  return fallback;
}

/**
 * Prunes expired checkpoints and sweeps orphaned CAS blobs across all registered workspaces
 * (plus any explicitly supplied `workspaceDirs`).
 */
export function cleanupRegisteredProjectCheckpoints(
  globalRegistry: GlobalRegistryService,
  opts?: { workspaceDirs?: string[]; includeArchived?: boolean },
): CrossProjectCheckpointCleanupResult {
  const globalSettings = globalRegistry.settings.getGlobalSettings();
  const listed = globalRegistry.listWorkspaces(opts?.includeArchived ?? true);
  const dirs = new Set<string>();

  for (const ws of [...listed.active, ...listed.archived]) {
    if (ws.workspaceDir) dirs.add(resolve(ws.workspaceDir));
  }
  for (const extra of opts?.workspaceDirs ?? []) {
    if (typeof extra === 'string' && extra.trim()) dirs.add(resolve(extra));
  }

  const perWorkspace: WorkspaceCheckpointPruneResult[] = [];
  let scannedWorkspaces = 0;
  let cleanedWorkspaces = 0;
  let removedCheckpoints = 0;
  let removedObjects = 0;
  let reclaimedBytes = 0;

  for (const dir of dirs) {
    if (!existsSync(join(dir, '.matrix', 'checkpoints'))) continue;
    scannedWorkspaces++;
    const retentionCount = resolveWorkspaceRetentionCount(dir, globalSettings);
    const res = pruneWorkspaceCheckpoints(dir, retentionCount);
    perWorkspace.push(res);
    if (res.removedCheckpoints > 0 || res.removedObjects > 0) {
      cleanedWorkspaces++;
      removedCheckpoints += res.removedCheckpoints;
      removedObjects += res.removedObjects;
      reclaimedBytes += res.reclaimedBytes;
    }
  }

  return {
    scannedWorkspaces,
    cleanedWorkspaces,
    removedCheckpoints,
    removedObjects,
    reclaimedBytes,
    perWorkspace,
  };
}
