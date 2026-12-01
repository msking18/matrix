/**
 * @fileoverview Grouped dual-scope `.ag-memory-mcp` search helper across active and recent workspaces (`apps/desktop`).
 */
import { basename, resolve } from 'node:path';
import { listAllProjectMemories, readGlobalMemoryDb } from '../../../../../packages/memory-bridge/src/index.ts';
import type { DualScopeMemoryResult, DualScopeMemorySearchInput, ProjectMemoryGroup } from '../../ipc/harness-contracts.ts';

interface WorkspaceEntry {
  workspaceDir: string;
  workspaceName: string;
  isActive: boolean;
}

const normalizeKey = (dir: string): string => {
  const resolved = resolve(dir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

/**
 * Searches `.ag-memory-mcp` across the active workspace, recent workspaces, and global memory DB,
 * returning both grouped per-project results and backwards-compatible top-level arrays.
 */
export function searchGroupedProjectMemories(params: {
  activeWorkspaceDir: string;
  recentWorkspaces: Array<{ workspaceDir: string; workspaceName?: string }>;
  input?: DualScopeMemorySearchInput;
  agMemoryDataDir?: string;
}): DualScopeMemoryResult {
  const { activeWorkspaceDir, recentWorkspaces, input, agMemoryDataDir } = params;
  const scope = input?.scope ?? 'all';
  const hasQuery = Boolean(input?.query?.trim());
  const seen = new Set<string>();
  const ordered: WorkspaceEntry[] = [];

  if (activeWorkspaceDir?.trim()) {
    const resolved = resolve(activeWorkspaceDir);
    seen.add(normalizeKey(resolved));
    ordered.push({ workspaceDir: resolved, workspaceName: basename(resolved) || resolved, isActive: true });
  }

  if (input?.includeRecent !== false) {
    for (const recent of recentWorkspaces) {
      if (!recent.workspaceDir?.trim()) continue;
      const resolved = resolve(recent.workspaceDir);
      const key = normalizeKey(resolved);
      if (seen.has(key)) continue;
      seen.add(key);
      ordered.push({
        workspaceDir: resolved,
        workspaceName: recent.workspaceName?.trim() || basename(resolved) || resolved,
        isActive: false,
      });
    }
  }

  const projectGroups: ProjectMemoryGroup[] = [];
  if (scope !== 'global') {
    for (const entry of ordered.slice(0, 12)) {
      try {
        const res = listAllProjectMemories(entry.workspaceDir, {
          dataRoot: agMemoryDataDir,
          category: input?.category,
          query: input?.query,
          limit: input?.limit,
        });
        const nodes = res.nodes.map((n) => ({ ...n }));
        const deadEnds = res.deadEnds.map((d) => ({ ...d }));
        if (hasQuery && nodes.length === 0 && deadEnds.length === 0) continue;
        projectGroups.push({
          workspaceDir: entry.workspaceDir,
          workspaceName: entry.workspaceName,
          isActive: entry.isActive,
          initialized: res.initialized,
          nodes,
          deadEnds,
        });
      } catch {
        if (!hasQuery && entry.isActive) {
          projectGroups.push({
            workspaceDir: entry.workspaceDir,
            workspaceName: entry.workspaceName,
            isActive: true,
            initialized: false,
            nodes: [],
            deadEnds: [],
          });
        }
      }
    }
  }

  const globalRes = scope !== 'project'
    ? readGlobalMemoryDb({ dataRoot: agMemoryDataDir, category: input?.category, query: input?.query, limit: input?.limit })
    : { available: false, nodes: [] };

  const activeGroup = projectGroups.find((g) => g.isActive);
  return {
    projectInitialized: activeGroup ? activeGroup.initialized : projectGroups.some((g) => g.initialized),
    globalAvailable: globalRes.available,
    projectNodes: activeGroup ? activeGroup.nodes : [],
    globalNodes: globalRes.nodes,
    deadEnds: activeGroup ? activeGroup.deadEnds : [],
    projectGroups,
  };
}
