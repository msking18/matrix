/**
 * @fileoverview Filesystem, provenance, and VCS helpers for SwarmWorktreeCoordinator.
 */

import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import type { ProvenanceRepository } from '../../../../../packages/storage/src/index.ts';
import { reconcileSpansAfterFileEdit } from '../../../../../packages/vcs-provenance/src/index.ts';
import type {
  TrialMergeBranchInput,
  TrialMergeReport,
  VcsCommandRunner,
} from '../../../../../packages/vcs-provenance/src/vcs-types.ts';

export interface SwarmWorkerWorktree {
  workerId: string;
  workerName: string;
  rootWorkspaceDir: string;
  worktreePath: string;
  branch: string;
  baseRevisionId?: string;
  memoryWorkspaceDir: string;
}

export interface SwarmReconcileResult {
  status: 'MERGED' | 'CONFLICT';
  report: TrialMergeReport;
  appliedFiles: string[];
  conflictFiles: string[];
  preservedWorktrees: SwarmWorkerWorktree[];
}

/** Returns modified or untracked workspace-relative file paths in a worker worktree. */
export async function collectWorkerFiles(
  runner: VcsCommandRunner,
  worktreePath: string,
  baseRef: string,
): Promise<string[]> {
  const [diffRes, untrackedRes] = await Promise.all([
    runner('git', ['diff', '--name-only', baseRef], worktreePath),
    runner('git', ['ls-files', '--others', '--exclude-standard'], worktreePath),
  ]);
  const tracked = diffRes.exitCode === 0 ? diffRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
  const untracked = untrackedRes.exitCode === 0 ? untrackedRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
  return Array.from(new Set([...tracked, ...untracked]))
    .map((p) => p.replace(/\\/g, '/'))
    .filter((p) => !p.startsWith('.matrix/') && !p.startsWith('.git/'));
}

/** Fetches the content of a file at base revision or on root disk. */
export async function fetchBaseFileContent(
  runner: VcsCommandRunner,
  workspaceDir: string,
  relPath: string,
  baseRevisionId?: string,
): Promise<string | null> {
  const normRel = relPath.replace(/\\/g, '/');
  if (baseRevisionId) {
    const showRes = await runner('git', ['show', `${baseRevisionId}:${normRel}`], workspaceDir);
    if (showRes.exitCode === 0) return showRes.stdout;
  } else {
    const headRes = await runner('git', ['show', `HEAD:${normRel}`], workspaceDir);
    if (headRes.exitCode === 0) return headRes.stdout;
  }
  const localPath = path.join(workspaceDir, normRel);
  if (existsSync(localPath)) {
    try {
      return await fs.readFile(localPath, 'utf8');
    } catch {
      return null;
    }
  }
  return null;
}

/** Records line/AST provenance spans for an applied file in ProvenanceRepository. */
export function recordProvenanceForFile(
  provRepo: ProvenanceRepository,
  projectId: string,
  swarmId: string,
  filePath: string,
  content: string,
): void {
  try {
    const existing = provRepo.getFileSpans(projectId, filePath, true);
    const reconciled = reconcileSpansAfterFileEdit(existing, content, {
      projectId,
      filePath,
      authorType: 'LLM',
      conversationNodeId: swarmId,
      turnId: `swarm-${swarmId}`,
    });
    provRepo.replaceFileSpans(projectId, filePath, reconciled);
  } catch {
    // Best-effort provenance recording
  }
}

/** Writes non-conflicting merged files to workspaceDir and updates provenance. */
export async function applyCleanMergedFiles(params: {
  workspaceDir: string;
  projectId: string;
  swarmId: string;
  mergedFiles: Record<string, string>;
  baseFiles: Record<string, string>;
  provRepo?: ProvenanceRepository;
}): Promise<string[]> {
  const applied: string[] = [];
  for (const [filePath, content] of Object.entries(params.mergedFiles)) {
    if (!Object.hasOwn(params.baseFiles, filePath) || params.baseFiles[filePath] !== content) {
      const target = path.join(params.workspaceDir, filePath);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content, 'utf8');
      applied.push(filePath);
      if (params.provRepo) {
        recordProvenanceForFile(params.provRepo, params.projectId, params.swarmId, filePath, content);
      }
    }
  }
  return applied.sort();
}

/** Collects concurrent root workspace modifications relative to `baseFiles` as a merge branch. */
export async function collectRootModifiedBranch(
  workspaceDir: string,
  candidatePaths: Iterable<string>,
  baseFiles: Record<string, string>,
): Promise<TrialMergeBranchInput | null> {
  const rootModifiedFiles: Record<string, string> = {};
  for (const rel of candidatePaths) {
    const rootPath = path.join(workspaceDir, rel);
    if (!existsSync(rootPath)) continue;
    const content = await fs.readFile(rootPath, 'utf8');
    if (!Object.hasOwn(baseFiles, rel) || content !== baseFiles[rel]) {
      rootModifiedFiles[rel] = content;
    }
  }
  return Object.keys(rootModifiedFiles).length > 0
    ? { nodeId: 'root', modelId: 'workspace', files: rootModifiedFiles }
    : null;
}
