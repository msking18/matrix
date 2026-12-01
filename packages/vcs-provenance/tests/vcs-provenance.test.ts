/**
 * @fileoverview Unit and integration tests for `@matrix/vcs-provenance` (Phase 3 Verification Gate).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import './vcs-remediation.test.ts';
import type { ProvenanceCommitManifest, UsageLedgerRecord } from '../../shared-types/src/index.ts';
import type { VcsCommandRunner } from '../src/index.ts';
import {
  computeRepositoryAttributionSummary,
  createProvenanceSpansFromEdit,
  detectVcsAdapter,
  extractAstSymbols,
  getFileBlameLines,
  GitProvenanceAdapter,
  JujutsuProvenanceAdapter,
  reconcileSpansAfterFileEdit,
  SvnProvenanceAdapter,
  SwarmMergeReconciler,
} from '../src/index.ts';

const SAMPLE_SRC = [
  'export class TokenService {',
  '  validateToken(raw: string): boolean {',
  '    const trimmed = raw.trim();',
  '    return trimmed.startsWith("mtx_");',
  '  }',
  '}',
].join('\n');

describe('AST & Line-Hash Provenance Reconciliation', () => {
  it('extracts nested AST symbols and preserves LLM attribution across shifts and partial edits', () => {
    const symbols = extractAstSymbols(SAMPLE_SRC);
    assert.ok(symbols.some((s) => s.symbolPath === 'TokenService.validateToken'));

    const llmSpan = createProvenanceSpansFromEdit({
      projectId: 'proj-1', conversationNodeId: 'node-gemini', turnId: 'turn-1',
      filePath: 'src/token.ts', startLine: 2, endLine: 5, fileContent: SAMPLE_SRC,
      authorType: 'LLM', provider: 'gemini', requestedModelId: 'openrouter/auto',
      modelId: 'gemini-2.5-pro', upstreamProvider: 'Google Vertex', costUsd: 0.04,
    });
    assert.equal(llmSpan.astSymbolPath, 'TokenService.validateToken');

    const shiftedSrc = `import { hash } from 'node:crypto';\nimport { log } from './log.ts';\n\n${SAMPLE_SRC}`;
    const afterShift = reconcileSpansAfterFileEdit([llmSpan], shiftedSrc);
    const shiftedLlm = afterShift.find((s) => s.id === llmSpan.id);
    assert.equal(shiftedLlm?.startLine, 5);
    assert.equal(shiftedLlm?.endLine, 8);
    assert.equal(shiftedLlm?.modelId, 'gemini-2.5-pro');

    const partialEditSrc = shiftedSrc.replace('return trimmed.startsWith("mtx_");', 'return trimmed.length > 8;');
    const afterPartial = reconcileSpansAfterFileEdit(afterShift, partialEditSrc, { authorType: 'HUMAN' });
    assert.ok(afterPartial.some((s) => s.status === 'DIRTY' && s.authorType === 'LLM' && s.modelId === 'gemini-2.5-pro'));
    assert.ok(afterPartial.some((s) => s.status === 'DIRTY' && s.authorType === 'HUMAN'));
    assert.ok(afterPartial.some((s) => s.status === 'OVERWRITTEN'));
  });
});

describe('Pluggable VCS Adapters (Git, Jujutsu, SVN & Directory Fallback)', () => {
  it('writes .git/info/exclude and round-trips Git Notes + jj + svn manifests', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'matrix-git-test-'));
    try {
      await fs.mkdir(path.join(tmpDir, '.git', 'info'), { recursive: true });
      const notes = new Map<string, string>();
      const runner: VcsCommandRunner = async (cmd, args) => {
        if (cmd === 'git' && args[0] === 'notes' && args.includes('add')) {
          notes.set(args[args.length - 1]!, args[args.indexOf('-m') + 1]!);
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (cmd === 'git' && args[0] === 'notes' && args.includes('show')) {
          return { exitCode: 0, stdout: notes.get(args[args.length - 1]!) ?? '', stderr: '' };
        }
        if (cmd === 'git' && args[0] === 'rev-parse') {
          return { exitCode: 0, stdout: 'true', stderr: '' };
        }
        if (cmd === 'svn' && args[0] === 'propget') {
          return { exitCode: 1, stdout: '', stderr: 'revprop lookup disabled; test JSONL fallback' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      };
      const git = new GitProvenanceAdapter(runner);
      const handle = await git.createIsolatedWorkspace(tmpDir, 'feat/jwt');
      assert.equal(handle.kind, 'git');
      const excludeText = await fs.readFile(path.join(tmpDir, '.git', 'info', 'exclude'), 'utf8');
      assert.ok(excludeText.includes('.matrix/'));

      const manifest: ProvenanceCommitManifest = {
        schemaVersion: '1.0', revisionId: 'rev-123', committedAt: '2026-11-18T12:00:00Z',
        totalAttributedCostUsd: 0.04, spans: [],
      };
      await git.persistCommitProvenance(tmpDir, 'rev-123', manifest);
      assert.equal((await git.readCommitProvenance(tmpDir, 'rev-123'))?.revisionId, 'rev-123');

      const jj = new JujutsuProvenanceAdapter(runner);
      await jj.persistCommitProvenance(tmpDir, 'jj-chg-1', { ...manifest, revisionId: 'jj-chg-1' });
      assert.equal((await jj.readCommitProvenance(tmpDir, 'jj-chg-1'))?.revisionId, 'jj-chg-1');

      const svn = new SvnProvenanceAdapter(runner);
      await svn.persistCommitProvenance(tmpDir, '42', { ...manifest, revisionId: '42' });
      assert.equal((await svn.readCommitProvenance(tmpDir, '42'))?.revisionId, '42');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('auto-detects UniversalSidecarAdapter and merges snapshot edits + JSONL provenance', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'matrix-fallback-test-'));
    try {
      await fs.writeFile(path.join(tmpDir, 'app.ts'), 'export const v = 1;\n', 'utf8');
      const adapter = await detectVcsAdapter(tmpDir);
      assert.equal(adapter.kind, 'directory-fallback');

      const handle = await adapter.createIsolatedWorkspace(tmpDir, 'task-alpha');
      await fs.writeFile(path.join(handle.isolatedPath, 'app.ts'), 'export const v = 2;\n', 'utf8');
      const mergeRes = await adapter.mergeOrApplyWorkspace(handle);
      assert.equal(mergeRes.merged, true);
      assert.equal(await fs.readFile(path.join(tmpDir, 'app.ts'), 'utf8'), 'export const v = 2;\n');

      await adapter.persistCommitProvenance(tmpDir, 'snap-1', {
        schemaVersion: '1.0', revisionId: 'snap-1', committedAt: '2026-11-18T12:00:00Z',
        totalAttributedCostUsd: 0.01, spans: [],
      });
      assert.equal((await adapter.readCommitProvenance(tmpDir, 'snap-1'))?.revisionId, 'snap-1');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('SwarmMergeReconciler & Attribution Analytics', () => {
  it('merges disjoint edits cleanly and flags contract violations & overlapping edits', async () => {
    const reconciler = new SwarmMergeReconciler();
    const lock = reconciler.lockSharedContracts('feat-1', { 'types.ts': 'export type Id = string;' });
    const baseFiles = { 'types.ts': 'export type Id = string;', 'mod.ts': 'line1\nline2\nline3\nline4\nline5' };

    const cleanReport = await reconciler.performTrialMerge({
      scopeId: 'feat-1',
      baseFiles,
      contractLock: lock,
      branches: [
        { nodeId: 'n-gemini', modelId: 'gemini-2.5-pro', files: { ...baseFiles, 'mod.ts': 'line1-g\nline2\nline3\nline4\nline5' } },
        { nodeId: 'n-claude', modelId: 'claude-sonnet-4', files: { ...baseFiles, 'mod.ts': 'line1\nline2\nline3\nline4\nline5-c' } },
      ],
      verifyBuild: async () => ({ passed: true }),
    });
    assert.equal(cleanReport.clean, true);
    assert.equal(cleanReport.mergedFiles['mod.ts'], 'line1-g\nline2\nline3\nline4\nline5-c');

    const conflictReport = await reconciler.performTrialMerge({
      scopeId: 'feat-1',
      baseFiles,
      contractLock: lock,
      branches: [
        { nodeId: 'n-a', modelId: 'gemini-2.5-pro', files: { 'types.ts': 'export type Id = number;', 'mod.ts': 'A\nline2\nline3\nline4\nline5' } },
        { nodeId: 'n-b', modelId: 'claude-sonnet-4', files: { 'types.ts': 'export type Id = string;', 'mod.ts': 'B\nline2\nline3\nline4\nline5' } },
      ],
    });
    assert.equal(conflictReport.clean, false);
    assert.ok(conflictReport.conflicts.some((c) => c.reason === 'CONTRACT_LOCK_VIOLATION'));
    assert.ok(conflictReport.conflicts.some((c) => c.reason === 'OVERLAPPING_EDIT'));
    assert.equal(conflictReport.recommendedResolutionNode?.nodeType, 'MERGE_RESOLUTION');
  });

  it('projects per-line blame and computes repository model composition & ROI', () => {
    const span = createProvenanceSpansFromEdit({
      projectId: 'p1', conversationNodeId: 'n1', turnId: 't1',
      filePath: 'src/core/auth.ts', startLine: 1, endLine: 4, fileContent: 'a\nb\nc\nd\ne',
      authorType: 'LLM', provider: 'gemini', modelId: 'gemini-2.5-pro', costUsd: 0.05,
    });
    const blame = getFileBlameLines('src/core/auth.ts', 5, [span]);
    assert.equal(blame[0]?.modelId, 'gemini-2.5-pro');
    assert.equal(blame[4]?.authorType, 'HUMAN');

    const usage: UsageLedgerRecord[] = [{
      id: 'u1', timestamp: '2026-11-18T12:00:00Z', dateDay: '2026-11-18', dateMonth: '2026-11',
      projectId: 'p1', conversationNodeId: 'n1', apiKeyId: 'k1', provider: 'gemini',
      requestedModelId: 'gemini-2.5-pro', modelId: 'gemini-2.5-pro', wasModelSwapped: false,
      role: 'coder', inputTokens: 500, outputTokens: 200, cachedReadTokens: 0, cachedWriteTokens: 0,
      reasoningTokens: 0, totalTokens: 700, costUsd: 0.05, latencyMs: 400, wasDeadEnd: false,
    }];
    const summary = computeRepositoryAttributionSummary([span], usage);
    assert.equal(summary.totalTrackedLines, 4);
    assert.equal(summary.byModel[0]?.sharePct, 100);
    assert.equal(summary.byDirectory[0]?.directory, 'src/core');
    assert.equal(summary.survivalRoi[0]?.survivalRate, 1);
  });
});
