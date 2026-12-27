/**
 * @fileoverview Swarm Worktree Coordinator and SwarmMergeReconciler wiring.
 * Provisions worker worktrees, reconciles 3-way trial merges, applies clean
 * outputs, records provenance spans, and cleans up worktree branches.
 */

import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import type { ProvenanceRepository } from '../../../../../packages/storage/src/index.ts';
import {
  execVcsRunner,
  GitProvenanceAdapter,
  SwarmMergeReconciler,
} from '../../../../../packages/vcs-provenance/src/index.ts';
import type {
  SwarmContractLock,
  TrialMergeBranchInput,
  VcsCommandRunner,
} from '../../../../../packages/vcs-provenance/src/vcs-types.ts';
import { ChatWorktreeService } from '../workspace/chat-worktree-service.ts';
import {
  applyCleanMergedFiles,
  collectRootModifiedBranch,
  collectWorkerFiles,
  fetchBaseFileContent,
  syncUpstreamWorktreeFiles,
  type SwarmReconcileResult,
  type SwarmWorkerWorktree,
} from './swarm-worktree.helper.ts';

export type { SwarmReconcileResult, SwarmWorkerWorktree };

export class SwarmWorktreeCoordinator {
  private readonly runner: VcsCommandRunner;
  private readonly gitAdapter: GitProvenanceAdapter;
  private readonly chatWorktreeService: ChatWorktreeService;
  private readonly reconciler: SwarmMergeReconciler;
  private readonly provisionLocks = new Map<string, Promise<unknown>>();

  constructor(
    runner: VcsCommandRunner = execVcsRunner,
    chatWorktreeService?: ChatWorktreeService,
    gitAdapter?: GitProvenanceAdapter,
    reconciler?: SwarmMergeReconciler,
  ) {
    this.runner = runner;
    this.chatWorktreeService = chatWorktreeService ?? new ChatWorktreeService(runner);
    this.gitAdapter = gitAdapter ?? new GitProvenanceAdapter(runner);
    this.reconciler = reconciler ?? new SwarmMergeReconciler();
  }

  /** Returns true when `workspaceDir` is a valid Git repository. */
  async isGitRepo(workspaceDir: string): Promise<boolean> {
    return this.gitAdapter.detect(workspaceDir);
  }

  /** Provisions an isolated worker worktree, serializing per repo to avoid Windows `.git/*.lock` races. */
  async provisionWorkerWorktree(params: {
    workspaceDir: string;
    swarmId: string;
    workerId: string;
    workerName: string;
  }): Promise<SwarmWorkerWorktree> {
    const key = path.resolve(params.workspaceDir).toLowerCase();
    const prev = this.provisionLocks.get(key) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
      if (!(await this.gitAdapter.detect(params.workspaceDir))) {
        throw new Error(`Workspace is not a Git repository: ${params.workspaceDir}`);
      }
      const branchOrTaskName = `swarm-${params.swarmId}-${params.workerId}`;
      const handle = await this.gitAdapter.createIsolatedWorkspace(params.workspaceDir, branchOrTaskName);
      return {
        workerId: params.workerId,
        workerName: params.workerName,
        rootWorkspaceDir: params.workspaceDir,
        worktreePath: handle.isolatedPath,
        branch: handle.branchOrTaskId,
        baseRevisionId: handle.baseRevisionId,
        memoryWorkspaceDir: params.workspaceDir,
      };
    });
    this.provisionLocks.set(key, run);
    try {
      return await run;
    } finally {
      if (this.provisionLocks.get(key) === run) this.provisionLocks.delete(key);
    }
  }

  /** Cleans up worker worktrees after stopping child processes to prevent Windows EBUSY locks. */
  async cleanupWorktrees(params: {
    workspaceDir: string;
    workers: SwarmWorkerWorktree[];
    stopScopedProcesses?: (worktreePath: string) => Promise<void> | void;
  }): Promise<{ removedCount: number }> {
    let removedCount = 0;
    for (const worker of params.workers) {
      try {
        if (params.stopScopedProcesses) {
          await params.stopScopedProcesses(worker.worktreePath);
        }
        const res = await this.chatWorktreeService.removeWorktree({
          workspaceDir: params.workspaceDir,
          worktreePath: worker.worktreePath,
          branch: worker.branch,
        });
        if (res.removed) removedCount++;
      } catch {
        // Best-effort cleanup
      }
    }
    return { removedCount };
  }

  /** Copies completed upstream worktree edits into a dependent worker's worktree. */
  async syncUpstreamFiles(target: SwarmWorkerWorktree, upstreams: SwarmWorkerWorktree[]): Promise<string[]> {
    return syncUpstreamWorktreeFiles({ runner: this.runner, target, upstreams });
  }

  /** Reconciles worker branches via 3-way trial merge, writes clean files, and cleans worktrees. */
  async reconcileAndApply(params: {
    workspaceDir: string;
    projectId: string;
    swarmId: string;
    workers: SwarmWorkerWorktree[];
    contractLockFiles?: string[];
    provRepo?: ProvenanceRepository;
    stopScopedProcesses?: (worktreePath: string) => Promise<void> | void;
  }): Promise<SwarmReconcileResult> {
    const candidatePaths = new Set<string>();
    for (const file of params.contractLockFiles ?? []) candidatePaths.add(file.replace(/\\/g, '/'));

    const branches: TrialMergeBranchInput[] = [];
    const baseRevisionId = params.workers[0]?.baseRevisionId;

    for (const worker of params.workers) {
      const baseRef = worker.baseRevisionId || 'HEAD';
      const modified = await collectWorkerFiles(this.runner, worker.worktreePath, baseRef);
      const branchFiles: Record<string, string> = {};
      for (const rel of modified) {
        const fullPath = path.join(worker.worktreePath, rel);
        if (!existsSync(fullPath)) continue;
        const content = await fs.readFile(fullPath, 'utf8');
        if (worker.syncedUpstreamContent && Object.hasOwn(worker.syncedUpstreamContent, rel) && worker.syncedUpstreamContent[rel] === content) continue;
        candidatePaths.add(rel);
        branchFiles[rel] = content;
      }
      branches.push({ nodeId: worker.workerId, modelId: worker.workerName, files: branchFiles });
    }

    const baseFiles: Record<string, string> = {};
    for (const rel of candidatePaths) {
      const content = await fetchBaseFileContent(this.runner, params.workspaceDir, rel, baseRevisionId);
      if (content !== null) baseFiles[rel] = content;
    }

    const rootBranch = await collectRootModifiedBranch(params.workspaceDir, candidatePaths, baseFiles);
    if (rootBranch) branches.push(rootBranch);

    let contractLock: SwarmContractLock | undefined;
    if (params.contractLockFiles && params.contractLockFiles.length > 0) {
      const lockFiles: Record<string, string> = {};
      for (const f of params.contractLockFiles) {
        const norm = f.replace(/\\/g, '/');
        if (Object.hasOwn(baseFiles, norm)) lockFiles[norm] = baseFiles[norm];
      }
      contractLock = this.reconciler.lockSharedContracts(params.swarmId, lockFiles);
    }

    const report = await this.reconciler.performTrialMerge({
      scopeId: params.swarmId,
      baseFiles,
      branches,
      contractLock,
    });

    if (!report.clean) {
      return {
        status: 'CONFLICT',
        report,
        appliedFiles: [],
        conflictFiles: report.conflicts.map((c) => c.filePath),
        preservedWorktrees: params.workers,
      };
    }

    const appliedFiles = await applyCleanMergedFiles({
      workspaceDir: params.workspaceDir,
      projectId: params.projectId,
      swarmId: params.swarmId,
      mergedFiles: report.mergedFiles,
      baseFiles,
      provRepo: params.provRepo,
    });

    await this.cleanupWorktrees({
      workspaceDir: params.workspaceDir,
      workers: params.workers,
      stopScopedProcesses: params.stopScopedProcesses,
    });

    return { status: 'MERGED', report, appliedFiles, conflictFiles: [], preservedWorktrees: [] };
  }
}
