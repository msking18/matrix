import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureMatrixGitExcluded, resolveProjectScratchDir } from '../src/server/workspace/workspace-scratch.helper.ts';
import { executeAgentTool } from '../src/server/turns/tools/agent-tools-executor.ts';
import { isProtectedPathOrCommand } from '../../../packages/security-vault/src/index.ts';

describe('Hybrid Storage: .git/info/exclude & global per-conversation scratchDir', () => {
  it('appends .matrix/ to .git/info/exclude idempotently and no-ops on non-git dirs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mx-excl-'));
    try {
      assert.equal(ensureMatrixGitExcluded(dir), false);
      execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });

      assert.equal(ensureMatrixGitExcluded(dir), true);
      const excludeText = readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf8');
      assert.match(excludeText, /^\.matrix\/$/m);

      // Second call is an idempotent no-op
      assert.equal(ensureMatrixGitExcluded(dir), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('creates an isolated global scratchDir and allows project write_file/read_file inside it', async () => {
    const wsDir = mkdtempSync(join(tmpdir(), 'mx-ws-'));
    const scratchBase = mkdtempSync(join(tmpdir(), 'mx-scratch-base-'));
    try {
      const scratchDir = resolveProjectScratchDir(wsDir, 'node-123', scratchBase);
      assert.ok(existsSync(scratchDir));
      assert.ok(!scratchDir.startsWith(wsDir));

      const targetFile = join(scratchDir, 'notes.txt');
      assert.equal(isProtectedPathOrCommand(join(wsDir, '.matrix', 'scratch', 'temp.py')).blocked, false);
      const wr = await executeAgentTool(
        { mode: 'project', workspaceDir: wsDir, scratchDir, checkpointId: 'ckpt-test' },
        { id: 'w1', name: 'write_file', arguments: { filePath: targetFile, content: 'temp scratch data\n' } },
      );
      assert.match(wr.output, /"ok":true|"written":true|Created|Wrote/i);

      const rd = await executeAgentTool(
        { mode: 'project', workspaceDir: wsDir, scratchDir, checkpointId: 'ckpt-test' },
        { id: 'r1', name: 'read_file', arguments: { filePath: targetFile } },
      );
      assert.match(rd.output, /temp scratch data/);
    } finally {
      rmSync(wsDir, { recursive: true, force: true });
      rmSync(scratchBase, { recursive: true, force: true });
    }
  });
});
