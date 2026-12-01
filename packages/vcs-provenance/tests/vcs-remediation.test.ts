/**
 * @fileoverview Regression tests for VCS provenance, AST destructuring, colocated jj/git detection, and 3-branch merge conflicts.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { VcsCommandRunner } from '../src/index.ts';
import {
  computeRepositoryAttributionSummary,
  createProvenanceSpansFromEdit,
  detectVcsAdapter,
  extractAstSymbols,
  GitProvenanceAdapter,
  MercurialProvenanceAdapter,
  reconcileSpansAfterFileEdit,
  SwarmMergeReconciler,
} from '../src/index.ts';

describe('VCS & Provenance Remediation Regressions', () => {
  it('generates unique -part- and -overwritten- span IDs across sequential partial edits and honors editAuthor.filePath', () => {
    const initial = ['l1', 'l2', 'l3', 'l4', 'l5', 'l6'].join('\n');
    const span = createProvenanceSpansFromEdit({
      idPrefix: 's', projectId: 'p1', conversationNodeId: 'n1', turnId: 't1',
      filePath: 'src/app.ts', startLine: 1, endLine: 6, fileContent: initial,
      authorType: 'LLM', provider: 'gemini', modelId: 'gemini-2.5-pro', costUsd: 0.06,
    });
    const edit1 = ['l1', 'l2', 'human-3', 'l4', 'l5', 'l6'].join('\n');
    const after1 = reconcileSpansAfterFileEdit([span], edit1, { authorType: 'HUMAN', turnId: 't2' });
    const edit2 = ['l1', 'human-2', 'human-3', 'l4', 'l5', 'l6'].join('\n');
    const after2 = reconcileSpansAfterFileEdit(after1, edit2, { authorType: 'HUMAN', turnId: 't3' });

    const ids = after2.map((s) => s.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(ids.some((id) => /-part-\d+-[0-9a-f]{8}$/.test(id)));
    assert.ok(ids.some((id) => /-overwritten-\d+-[0-9a-f]{8}$/.test(id)));

    const fresh = reconcileSpansAfterFileEdit([], 'export const a = 1;\n', { authorType: 'HUMAN', filePath: 'src/fresh.ts' });
    assert.equal(fresh[0]?.filePath, 'src/fresh.ts');
  });

  it('extracts AST symbols cleanly when parameters use destructuring braces', () => {
    const src = [
      'export function verify({ token }: { token: string }) {',
      '  const clean = token.trim();',
      '  return clean.length > 0;',
      '}',
    ].join('\n');
    const symbols = extractAstSymbols(src);
    assert.deepEqual(symbols, [{ symbolPath: 'verify', startLine: 1, endLine: 4 }]);
  });

  it('prefers Jujutsu over Git in colocated repos and hardens Git/Hg flags and JSON parsing', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'matrix-jj-git-'));
    try {
      await fs.mkdir(path.join(tmpDir, '.git'), { recursive: true });
      await fs.mkdir(path.join(tmpDir, '.jj'), { recursive: true });
      const detected = await detectVcsAdapter(tmpDir);
      assert.equal(detected.kind, 'jj');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }

    const calls: Array<{ cmd: string; args: string[] }> = [];
    const mockRunner: VcsCommandRunner = async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === 'git' && args[0] === 'notes' && args.includes('show')) return { exitCode: 0, stdout: '{invalid-json', stderr: '' };
      if (cmd === 'hg' && args[0] === 'pull') return { exitCode: 1, stdout: '', stderr: 'abort: pull error' };
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const git = new GitProvenanceAdapter(mockRunner);
    await git.mergeOrApplyWorkspace({ kind: 'git', rootWorkspacePath: '/r', isolatedPath: '/r/.matrix/w', branchOrTaskId: 'matrix/t' });
    assert.ok(calls.some((c) => c.cmd === 'git' && c.args[0] === 'merge' && c.args.includes('--no-edit')));
    assert.equal(await git.readCommitProvenance('/r', 'HEAD'), null);
    assert.ok(calls.some((c) => c.cmd === 'git' && c.args[0] === 'notes' && c.args.includes('--')));

    const hgFail = new MercurialProvenanceAdapter(mockRunner);
    const pullErr = await hgFail.mergeOrApplyWorkspace({ kind: 'hg', rootWorkspacePath: '/r', isolatedPath: '/r/.matrix/hg', branchOrTaskId: 't' });
    assert.equal(pullErr.merged, false);
    assert.match(pullErr.summary, /pull error/);

    const hgCalls: string[][] = [];
    const hgOk = new MercurialProvenanceAdapter(async (_cmd, args) => { hgCalls.push(args); return { exitCode: 0, stdout: 'ok', stderr: '' }; });
    await hgOk.mergeOrApplyWorkspace({ kind: 'hg', rootWorkspacePath: '/r', isolatedPath: '/r/.matrix/hg', branchOrTaskId: 't' });
    assert.deepEqual(hgCalls[1], ['merge', '--noninteractive', '--tool', 'internal:merge']);
  });

  it('includes all duplicate and conflicting branch nodeIds in 3-branch trial merge conflicts', async () => {
    const reconciler = new SwarmMergeReconciler();
    const baseFiles = { 'mod.ts': 'line1\nline2\nline3\nline4' };
    const report = await reconciler.performTrialMerge({
      scopeId: 'feat-3way',
      baseFiles,
      branches: [
        { nodeId: 'n-1', modelId: 'm1', files: { 'mod.ts': 'edit-A\nline2\nline3\nline4' } },
        { nodeId: 'n-2', modelId: 'm2', files: { 'mod.ts': 'edit-A\nline2\nline3\nline4' } },
        { nodeId: 'n-3', modelId: 'm3', files: { 'mod.ts': 'edit-B\nline2\nline3\nline4' } },
      ],
    });
    assert.equal(report.clean, false);
    assert.deepEqual([...(report.conflicts[0]?.involvedNodeIds ?? [])].sort(), ['n-1', 'n-2', 'n-3']);

    const s1 = createProvenanceSpansFromEdit({
      projectId: 'p', conversationNodeId: 'n1', turnId: 't1', filePath: 'src/a.ts',
      startLine: 1, endLine: 4, fileContent: 'a\nb\nc\nd', authorType: 'LLM',
      modelId: 'gemini-2.5-pro', costUsd: 0.02, createdAt: '2026-11-18T10:00:00Z',
    });
    const s2 = createProvenanceSpansFromEdit({
      projectId: 'p', conversationNodeId: 'n2', turnId: 't2', filePath: 'src/a.ts',
      startLine: 3, endLine: 4, fileContent: 'a\nb\nc\nd', authorType: 'LLM',
      modelId: 'claude-sonnet-4', costUsd: 0.03, createdAt: '2026-11-18T11:00:00Z',
    });
    const summary = computeRepositoryAttributionSummary([s1, s2], []);
    assert.equal(summary.totalTrackedLines, 4);
    assert.equal(summary.byModel.reduce((acc, m) => acc + m.costUsd, 0), 0.05);
  });
});
