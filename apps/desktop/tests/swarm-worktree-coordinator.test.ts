import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MatrixDatabase, applyMigrations, ProvenanceRepository } from '../../../packages/storage/src/index.ts';
import { SwarmWorktreeCoordinator } from '../src/server/swarm/swarm-worktree-coordinator.ts';

function initGitRepo(prefix: string): string {
  const repo = mkdtempSync(join(tmpdir(), prefix));
  execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'swarm@matrix.local'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Swarm Test'], { cwd: repo, stdio: 'ignore' });
  const sharedContent = 'export function computeTotal(): number {\n  const initial = 10;\n  const step1 = 1;\n  const step2 = 2;\n  const step3 = 3;\n  const step4 = 4;\n  const step5 = 5;\n  const step6 = 6;\n  const step7 = 7;\n  const finalize = 8;\n  const extra = 9;\n  return initial + step1 + finalize + extra;\n}';
  writeFileSync(join(repo, 'shared.ts'), sharedContent, 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: repo, stdio: 'ignore' });
  return repo;
}

test('provisionWorkerWorktree fails fast on non-git directory without creating stray folders', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-nongit-'));
  try {
    const coordinator = new SwarmWorktreeCoordinator();
    await assert.rejects(
      () => coordinator.provisionWorkerWorktree({ workspaceDir: dir, swarmId: 's1', workerId: 'w1', workerName: 'worker-1' }),
      /not a Git repository/i,
    );
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('provisionWorkerWorktree pins parent memory root to workspaceDir', async () => {
  const repo = initGitRepo('swarm-pin-');
  const coordinator = new SwarmWorktreeCoordinator();
  try {
    const worker = await coordinator.provisionWorkerWorktree({
      workspaceDir: repo,
      swarmId: 's-pin',
      workerId: 'w-1',
      workerName: '@backend',
    });
    assert.equal(worker.rootWorkspaceDir, repo);
    assert.equal(worker.memoryWorkspaceDir, repo);
    assert.notEqual(worker.worktreePath, repo);
    assert.ok(existsSync(worker.worktreePath));
    assert.ok(worker.branch.includes('swarm-s-pin'));
    await coordinator.cleanupWorktrees({ workspaceDir: repo, workers: [worker] });
    assert.ok(!existsSync(worker.worktreePath));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('clean parallel merge reconciles non-overlapping edits, applies to root, records provenance, stops processes and cleans up', async () => {
  const repo = initGitRepo('swarm-clean-');
  const coordinator = new SwarmWorktreeCoordinator();
  const db = new MatrixDatabase(':memory:');
  applyMigrations(db);
  const provRepo = new ProvenanceRepository(db);
  const stoppedWorktrees: string[] = [];

  try {
    const workerA = await coordinator.provisionWorkerWorktree({
      workspaceDir: repo,
      swarmId: 's-clean',
      workerId: 'worker-a',
      workerName: '@workerA',
    });
    const workerB = await coordinator.provisionWorkerWorktree({
      workspaceDir: repo,
      swarmId: 's-clean',
      workerId: 'worker-b',
      workerName: '@workerB',
    });

    // Worker A edits lines 1-2 of shared.ts and adds a.ts
    const linesA = readFileSync(join(workerA.worktreePath, 'shared.ts'), 'utf8').split(/\r?\n/);
    linesA[0] = 'export function computeTotalWorkerA(): number {';
    linesA[1] = '  const initial = 100;';
    writeFileSync(join(workerA.worktreePath, 'shared.ts'), linesA.join('\n'), 'utf8');
    writeFileSync(join(workerA.worktreePath, 'a.ts'), 'export const a = 42;\n', 'utf8');

    // Worker B edits lines 10-12 of shared.ts and adds b.ts
    const linesB = readFileSync(join(workerB.worktreePath, 'shared.ts'), 'utf8').split(/\r?\n/);
    linesB[9] = '  const finalize = 88;';
    linesB[10] = '  const extra = 99;';
    linesB[11] = '  return initial + finalize + extra;';
    writeFileSync(join(workerB.worktreePath, 'shared.ts'), linesB.join('\n'), 'utf8');
    writeFileSync(join(workerB.worktreePath, 'b.ts'), 'export const b = 84;\n', 'utf8');

    const result = await coordinator.reconcileAndApply({
      workspaceDir: repo,
      projectId: 'proj-clean',
      swarmId: 's-clean',
      workers: [workerA, workerB],
      provRepo,
      stopScopedProcesses: (wt) => { stoppedWorktrees.push(wt); },
    });

    assert.equal(result.status, 'MERGED');
    assert.deepEqual(result.conflictFiles, []);
    assert.deepEqual(result.preservedWorktrees, []);
    assert.ok(result.appliedFiles.includes('shared.ts'));
    assert.ok(result.appliedFiles.includes('a.ts'));
    assert.ok(result.appliedFiles.includes('b.ts'));

    const mergedShared = readFileSync(join(repo, 'shared.ts'), 'utf8');
    assert.ok(mergedShared.includes('computeTotalWorkerA'));
    assert.ok(mergedShared.includes('const initial = 100;'));
    assert.ok(mergedShared.includes('const finalize = 88;'));
    assert.ok(mergedShared.includes('const extra = 99;'));
    assert.equal(readFileSync(join(repo, 'a.ts'), 'utf8'), 'export const a = 42;\n');
    assert.equal(readFileSync(join(repo, 'b.ts'), 'utf8'), 'export const b = 84;\n');

    assert.ok(stoppedWorktrees.includes(workerA.worktreePath));
    assert.ok(stoppedWorktrees.includes(workerB.worktreePath));
    assert.ok(!existsSync(workerA.worktreePath));
    assert.ok(!existsSync(workerB.worktreePath));

    assert.ok(provRepo.getFileSpans('proj-clean', 'shared.ts').length > 0);
    assert.ok(provRepo.getFileSpans('proj-clean', 'a.ts').length > 0);
    assert.ok(provRepo.getFileSpans('proj-clean', 'b.ts').length > 0);
  } finally {
    db.close();
    rmSync(repo, { recursive: true, force: true });
  }
});

test('conflict preservation leaves both worktrees intact and preserves root file', async () => {
  const repo = initGitRepo('swarm-conf-');
  const coordinator = new SwarmWorktreeCoordinator();
  const originalShared = readFileSync(join(repo, 'shared.ts'), 'utf8');

  try {
    const workerA = await coordinator.provisionWorkerWorktree({
      workspaceDir: repo,
      swarmId: 's-conf',
      workerId: 'worker-a',
      workerName: '@workerA',
    });
    const workerB = await coordinator.provisionWorkerWorktree({
      workspaceDir: repo,
      swarmId: 's-conf',
      workerId: 'worker-b',
      workerName: '@workerB',
    });

    // Both workers modify line 1 differently
    const linesA = originalShared.split(/\r?\n/);
    linesA[0] = 'export function computeA(): number {';
    writeFileSync(join(workerA.worktreePath, 'shared.ts'), linesA.join('\n'), 'utf8');

    const linesB = originalShared.split(/\r?\n/);
    linesB[0] = 'export function computeB(): number {';
    writeFileSync(join(workerB.worktreePath, 'shared.ts'), linesB.join('\n'), 'utf8');

    const result = await coordinator.reconcileAndApply({
      workspaceDir: repo,
      projectId: 'proj-conf',
      swarmId: 's-conf',
      workers: [workerA, workerB],
    });

    assert.equal(result.status, 'CONFLICT');
    assert.deepEqual(result.conflictFiles, ['shared.ts']);
    assert.equal(result.preservedWorktrees.length, 2);
    assert.deepEqual(result.appliedFiles, []);

    // Root file must be untouched
    assert.equal(readFileSync(join(repo, 'shared.ts'), 'utf8'), originalShared);

    // Both worktrees must still exist on disk
    assert.ok(existsSync(workerA.worktreePath));
    assert.ok(existsSync(workerB.worktreePath));

    // Cleanup afterwards
    await coordinator.cleanupWorktrees({ workspaceDir: repo, workers: [workerA, workerB] });
    assert.ok(!existsSync(workerA.worktreePath));
    assert.ok(!existsSync(workerB.worktreePath));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
