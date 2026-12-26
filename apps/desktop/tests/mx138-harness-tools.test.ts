/**
 * @fileoverview Tests for MX-138 Pillars 1 & 2: mid-turn `ask_user` pause/resume via `ToolApprovalBroker`,
 * post-edit syntax diagnostics + `get_diagnostics`, argv-safe Git helpers (`git_status`, `git_diff`, `git_commit`),
 * and Strict Coordinator tool gating.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ToolApprovalBroker } from '../src/server/turns/guards/tool-approval-broker.ts';
import { createAskUserHook, runAskUserTool } from '../src/server/turns/tools/ask-user-tool.helper.ts';
import { runGetDiagnostics, runQuickPostEditDiagnostic } from '../src/server/turns/tools/diagnostics-tool.helper.ts';
import { runGitCommit, runGitDiff, runGitStatus } from '../src/server/turns/tools/git-tools.helper.ts';
import { getModeToolDefinitions } from '../src/server/turns/tools/agent-tools-defs.ts';
import { filterStrictCoordinatorTools, STRICT_COORDINATOR_BLOCKED_TOOLS } from '../src/server/turns/guards/strict-coordinator.helper.ts';

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'mtx-mx138-tools-'));
  try { fn(dir); } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
}

describe('MX-138 Pillars 1 & 2: ask_user, diagnostics & Git helpers', () => {
  it('pauses mid-turn on ask_user and resumes with selectedOptions/answer or skip', async () => {
    const broker = new ToolApprovalBroker();
    const events: Array<Record<string, unknown>> = [];
    const ac = new AbortController();
    const hook = createAskUserHook({
      approvalBroker: broker, runId: 'r1', nodeId: 'n1', workspaceId: 'ws1', mode: 'project',
      emitStatus: (p) => events.push(p), signal: ac.signal,
    });

    const pending = runAskUserTool(hook, {
      question: 'Which cache strategy?',
      options: [{ label: 'LRU', description: 'Evict oldest' }, 'TTL'],
      allowFreeText: true,
    });

    const list = broker.listPending('ws1');
    assert.equal(list.length, 1);
    assert.equal(list[0]?.conflictKind, 'ask_user');
    assert.equal(list[0]?.askPayload?.options?.length, 2);

    broker.resolveApproval(list[0]!.approvalId, {
      approved: true, action: 'answer', selectedOptions: ['LRU'], answer: 'LRU with 5m max',
    });
    const out = JSON.parse(await pending) as { ok: boolean; skipped: boolean; selectedOptions: string[]; answer: string };
    assert.equal(out.ok, true);
    assert.equal(out.skipped, false);
    assert.deepEqual(out.selectedOptions, ['LRU']);
    assert.equal(out.answer, 'LRU with 5m max');
    assert.equal(events.some((e) => e.state === 'TOOL_APPROVAL_REQUIRED'), true);
    assert.equal(events.some((e) => e.state === 'TOOL_APPROVAL_RESOLVED'), true);

    const skippedPromise = runAskUserTool(hook, { question: 'Optional note?' });
    const skipId = broker.listPending('ws1')[0]!.approvalId;
    broker.resolveApproval(skipId, { approved: false, action: 'skip', reason: 'Skipped by user' });
    const skipOut = JSON.parse(await skippedPromise) as { skipped: boolean };
    assert.equal(skipOut.skipped, true);
  });

  it('detects JSON, JS, and TS syntax errors via runQuickPostEditDiagnostic and runGetDiagnostics', () => {
    withTempDir((dir) => {
      const badJson = join(dir, 'bad.json');
      const goodJson = join(dir, 'good.json');
      const badJs = join(dir, 'bad.js');
      const goodTs = join(dir, 'good.ts');
      const badTs = join(dir, 'bad.ts');
      writeFileSync(badJson, '{ "a": }', 'utf8');
      writeFileSync(goodJson, '{ "a": 1 }', 'utf8');
      writeFileSync(badJs, 'export function broken( { return 1; }', 'utf8');
      writeFileSync(goodTs, 'export const ok: number = 42;\n', 'utf8');
      writeFileSync(badTs, 'export const bad: number = ;\n', 'utf8');

      assert.equal(runQuickPostEditDiagnostic(goodJson, 'good.json'), null);
      assert.equal(runQuickPostEditDiagnostic(badJson, 'bad.json')?.code, 'JSON_PARSE');
      assert.equal(runQuickPostEditDiagnostic(badJs, 'bad.js')?.severity, 'error');
      assert.equal(runQuickPostEditDiagnostic(goodTs, 'good.ts'), null);
      assert.equal(runQuickPostEditDiagnostic(badTs, 'bad.ts')?.code, 'TS_SYNTAX');

      const report = JSON.parse(runGetDiagnostics(dir, { filePaths: ['good.json', 'bad.json', 'bad.js', 'good.ts', 'bad.ts'], includeTypecheck: false })) as {
        ok: boolean; errorCount: number; diagnostics: Array<{ file: string; severity: string }>;
      };
      assert.equal(report.ok, true);
      assert.equal(report.errorCount, 3);
      assert.deepEqual(report.diagnostics.map((d) => d.file).sort(), ['bad.js', 'bad.json', 'bad.ts']);
    });
  });

  it('runs structured git_status, git_diff, and git_commit safely and blocks .env commits', () => {
    withTempDir((dir) => {
      const nonRepo = JSON.parse(runGitStatus(dir)) as { ok: boolean; isGitRepo: boolean };
      assert.equal(nonRepo.ok, true);
      assert.equal(nonRepo.isGitRepo, false);

      execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
      writeFileSync(join(dir, 'a.txt'), 'hello\n', 'utf8');
      writeFileSync(join(dir, '.env'), 'SECRET=123\n', 'utf8');

      const st1 = JSON.parse(runGitStatus(dir)) as { isGitRepo: boolean; untracked: string[] };
      assert.equal(st1.isGitRepo, true);
      assert.ok(st1.untracked.includes('a.txt'));

      assert.throws(() => runGitCommit(dir, { message: 'bad', files: ['.env'] }), /sensitive|protected/i);

      const committed = JSON.parse(runGitCommit(dir, { message: 'feat: initial', files: ['a.txt'] })) as { ok: boolean; commitHash: string; filesCommitted: string[] };
      assert.equal(committed.ok, true);
      assert.ok(committed.commitHash.length >= 4);
      assert.deepEqual(committed.filesCommitted, ['a.txt']);

      writeFileSync(join(dir, 'a.txt'), 'hello\nworld\n', 'utf8');
      const diff = JSON.parse(runGitDiff(dir, { filePath: 'a.txt' })) as { ok: boolean; filesChanged: number; insertions: number; diff: string };
      assert.equal(diff.ok, true);
      assert.equal(diff.filesChanged, 1);
      assert.equal(diff.insertions, 1);
      assert.ok(diff.diff.includes('+world'));
    });
  });

  it('registers MX-138 tools and blocks only git_commit in Strict Coordinator mode', () => {
    const projectNames = new Set(getModeToolDefinitions('project').map((t) => t.name));
    for (const name of ['ask_user', 'get_diagnostics', 'git_status', 'git_diff', 'git_commit']) {
      assert.ok(projectNames.has(name), `Missing project tool: ${name}`);
    }
    const coordNames = new Set((filterStrictCoordinatorTools(getModeToolDefinitions('project')) || []).map((t) => t.name));
    assert.ok(coordNames.has('ask_user'));
    assert.ok(coordNames.has('get_diagnostics'));
    assert.ok(coordNames.has('git_status'));
    assert.ok(coordNames.has('git_diff'));
    assert.ok(!coordNames.has('git_commit'));
    assert.ok(STRICT_COORDINATOR_BLOCKED_TOOLS.has('git_commit'));
  });
});
