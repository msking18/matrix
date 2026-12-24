/**
 * @fileoverview Helper for opening local projects, initializing new project workspaces,
 * and cloning remote Git repositories with offline fallback (`apps/desktop`).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { ensureProjectMemoryInitialized } from '../../../../../packages/memory-bridge/src/index.ts';
import type { WorkspaceContextPayload, WorkspaceService } from '../workspace/workspace-service.ts';
import { ensureMatrixGitExcluded } from '../workspace/workspace-scratch.helper.ts';

function initProjectMemorySafe(workspaceService: WorkspaceService, workspaceDir: string, projectName?: string, dataRoot?: string): void {
  const s = workspaceService.getSettings();
  if ((s.memoryBackend ?? 'builtin') !== 'builtin' || !(s.agMemoryAutoHydrate ?? true)) return;
  try {
    ensureProjectMemoryInitialized(workspaceDir, { projectName, dataRoot });
  } catch (err) {
    console.warn(`[project-init] Non-fatal project memory initialization warning for "${workspaceDir}":`, err instanceof Error ? err.message : String(err));
  }
}

/** Input parameters for creating, opening local, or cloning remote project workspaces. */
export interface OpenOrCreateProjectInput {
  mode: 'NEW' | 'LOCAL' | 'REMOTE';
  path: string;
  name?: string;
  usePathAsRoot?: boolean;
  createSubfolder?: boolean;
  remoteUrl?: string;
  initGit?: boolean;
}

/**
 * Opens an existing local project, initializes a new project directory,
 * or clones a remote Git repository and activates it in `WorkspaceService`.
 */
export async function openOrCreateProjectWorkspace(
  workspaceService: WorkspaceService,
  input: OpenOrCreateProjectInput,
  onWorkspaceActivated?: (workspaceDir: string) => void,
  agMemoryDataDir?: string,
): Promise<WorkspaceContextPayload> {
  if (input.mode === 'LOCAL') {
    const ctx = await workspaceService.switchWorkspace(input.path);
    initProjectMemorySafe(workspaceService, ctx.workspaceDir, ctx.workspaceName, agMemoryDataDir);
    onWorkspaceActivated?.(ctx.workspaceDir);
    return ctx;
  }
  if (input.mode === 'NEW') {
    const targetDir = !input.usePathAsRoot && input.name?.trim() ? resolve(input.path, input.name.trim()) : resolve(input.path);
    mkdirSync(targetDir, { recursive: true });
    if (input.initGit !== false) {
      try { execFileSync('git', ['init'], { cwd: targetDir, timeout: 3000, stdio: 'ignore', windowsHide: true }); } catch { /* ignore */ }
    }
    ensureMatrixGitExcluded(targetDir);
    const ctx = await workspaceService.switchWorkspace(targetDir);
    initProjectMemorySafe(workspaceService, ctx.workspaceDir, ctx.workspaceName, agMemoryDataDir);
    onWorkspaceActivated?.(ctx.workspaceDir);
    return ctx;
  }
  const remoteUrl = input.remoteUrl?.trim() ?? '';
  if (!remoteUrl) throw new Error('Remote repository URL must be non-empty');
  const targetDir = resolve(input.path);
  mkdirSync(resolve(targetDir, '..'), { recursive: true });
  try { execFileSync('git', ['clone', remoteUrl, targetDir], { timeout: 6000, stdio: 'ignore', windowsHide: true }); } catch { /* offline fallback */ }
  if (!existsSync(targetDir)) {
    mkdirSync(join(targetDir, '.matrix'), { recursive: true });
    writeFileSync(
      join(targetDir, '.matrix', 'remote-origin.json'),
      JSON.stringify({ remoteUrl, name: basename(targetDir), clonedAt: new Date().toISOString() }, null, 2),
      'utf8',
    );
  }
  const ctx = await workspaceService.switchWorkspace(targetDir);
  initProjectMemorySafe(workspaceService, ctx.workspaceDir, ctx.workspaceName, agMemoryDataDir);
  onWorkspaceActivated?.(ctx.workspaceDir);
  return ctx;
}

/** Alias preserving `openOrCreateProjectDir` naming. */
export const openOrCreateProjectDir = openOrCreateProjectWorkspace;

/** Filters and rounds finite `(x, y)` coordinate entries from untrusted layout payloads. */
export function sanitizeNodePositions(raw: unknown): Record<string, { x: number; y: number }> {
  const out: Record<string, { x: number; y: number }> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [nodeId, pos] of Object.entries(raw as Record<string, { x?: unknown; y?: unknown }>)) {
    if (!nodeId || !pos || typeof pos.x !== 'number' || typeof pos.y !== 'number') continue;
    if (Number.isFinite(pos.x) && Number.isFinite(pos.y)) out[nodeId] = { x: Math.round(pos.x), y: Math.round(pos.y) };
  }
  return out;
}
