import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatWorktreeService } from '../src/server/workspace/chat-worktree-service.ts';

function initGitRepo(prefix: string): string {
  const repo = mkdtempSync(join(tmpdir(), prefix));
  execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@matrix.local'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Matrix Test'], { cwd: repo, stdio: 'ignore' });
  writeFileSync(join(repo, 'app.txt'), 'v1\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
  return repo;
}

test('ChatWorktreeService rejects non-git directories cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-nongit-'));
  try {
    const svc = new ChatWorktreeService();
    await assert.rejects(() => svc.createForNode({ workspaceDir: dir, nodeId: 'node-1' }), /not a Git repository/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ChatWorktreeService creates, migrates dirty & untracked files, binds parent memory root, and cleans up processes before removal', async () => {
  const repo = initGitRepo('matrix-wt-');
  try {
    writeFileSync(join(repo, 'app.txt'), 'v2-dirty\n', 'utf8');
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src', 'extra.ts'), 'export const extra = 1;\n', 'utf8');

    const svc = new ChatWorktreeService();
    const info = await svc.createForNode({
      workspaceDir: repo,
      nodeId: 'node-abc',
      migrateDirtyFiles: ['app.txt', 'src/extra.ts'],
    });
    assert.ok(info.worktreePath.replace(/\\/g, '/').endsWith('/.matrix/worktrees/chat-node-abc'));
    assert.equal(readFileSync(join(info.worktreePath, 'app.txt'), 'utf8').replace(/\r\n/g, '\n'), 'v2-dirty\n');
    assert.equal(readFileSync(join(info.worktreePath, 'src', 'extra.ts'), 'utf8').replace(/\r\n/g, '\n'), 'export const extra = 1;\n');
    assert.deepEqual(info.migratedDirtyFiles.sort(), ['app.txt', 'src/extra.ts']);

    const dirs = svc.resolveExecutionDirs(repo, info.worktreePath);
    assert.equal(dirs.fsWorkingDir, info.worktreePath);
    assert.equal(dirs.memoryWorkspaceDir, repo);

    const fallbackDirs = svc.resolveExecutionDirs(repo, null);
    assert.equal(fallbackDirs.fsWorkingDir, repo);
    assert.equal(fallbackDirs.memoryWorkspaceDir, repo);

    let stoppedBeforeRemove = false;
    const removal = await svc.removeWorktree({
      workspaceDir: repo,
      worktreePath: info.worktreePath,
      branch: info.branch,
      stopScopedProcesses: () => {
        stoppedBeforeRemove = existsSync(info.worktreePath);
      },
    });
    assert.equal(stoppedBeforeRemove, true);
    assert.equal(removal.removed, true);
    assert.equal(existsSync(info.worktreePath), false);
    const branches = execFileSync('git', ['branch', '--list', info.branch], { cwd: repo, encoding: 'utf8' });
    assert.equal(branches.trim(), '');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('ChatWorktreeService previews diffs and merges worktree changes back into root', async () => {
  const repo = initGitRepo('matrix-wt-merge-');
  try {
    const svc = new ChatWorktreeService();
    const info = await svc.createForNode({ workspaceDir: repo, nodeId: 'node-merge' });
    writeFileSync(join(info.worktreePath, 'app.txt'), 'v1\nfrom-worktree\n', 'utf8');
    writeFileSync(join(info.worktreePath, 'notes.md'), '# Notes\n', 'utf8');

    const preview = await svc.getDiffPreview(repo, info.worktreePath);
    assert.ok(preview.files.includes('app.txt'));
    assert.ok(preview.files.includes('notes.md'));
    assert.match(preview.diffText, /from-worktree/);

    const mergeRes = await svc.mergeIntoRoot(info);
    assert.equal(mergeRes.merged, true);
    assert.deepEqual(mergeRes.conflictFiles, []);
    assert.ok(mergeRes.revisionId);
    assert.equal(readFileSync(join(repo, 'app.txt'), 'utf8').replace(/\r\n/g, '\n'), 'v1\nfrom-worktree\n');
    assert.equal(readFileSync(join(repo, 'notes.md'), 'utf8').replace(/\r\n/g, '\n'), '# Notes\n');

    await svc.removeWorktree({ workspaceDir: repo, worktreePath: info.worktreePath, branch: info.branch });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
