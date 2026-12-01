/**
 * @fileoverview End-to-end integration tests for F-15 (Task 6.1):
 * 1) Sandbox checkpointer rollback + parallel swarm 3-way trial merge & contract lock.
 * 2) Full provenance pipeline across `vcs-provenance` -> `storage` -> `desktop` -> `cli`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { ApiKeyRecord, UsageLedgerRecord } from '../../packages/shared-types/src/index.ts';
import { VaultEnclave, extractKeyHint } from '../../packages/security-vault/src/index.ts';
import { SandboxExecutor, WorkspaceCheckpointer } from '../../packages/sandbox/src/index.ts';
import { createProvenanceSpansFromEdit, reconcileSpansAfterFileEdit, SwarmMergeReconciler } from '../../packages/vcs-provenance/src/index.ts';
import { ApiKeysRepository, applyMigrations, MatrixDatabase, ProvenanceRepository, UsageLedgerRepository } from '../../packages/storage/src/index.ts';
import { buildFinOpsDashboardViewModel, buildMonacoBlameGutter, buildRepositoryProvenanceTreemap } from '../../apps/desktop/src/index.ts';
import { executeMatrixCli } from '../../apps/cli/src/index.ts';

test('Scenario 1: Sandbox Checkpointer rollback & Swarm 3-way trial merge with contract lock', async () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'matrix-e2e-'));
  const workspaceDir = path.join(tempRoot, 'workspace');
  const scratchDir = path.join(tempRoot, 'scratch');
  mkdirSync(path.join(workspaceDir, 'src'), { recursive: true });
  mkdirSync(scratchDir, { recursive: true });

  const originalTypes = 'export interface ServiceConfig {\n  retries: number;\n}\n';
  const originalService = [
    '// header comment', 'export const SERVICE_VERSION = 1;',
    'export function runTop(): string {', '  return "top-base";', '}',
    'export function runBottom(): string {', '  return "bottom-base";', '}',
  ].join('\n');

  try {
    const typesPath = path.join(workspaceDir, 'src', 'types.ts');
    const servicePath = path.join(workspaceDir, 'src', 'service.ts');
    writeFileSync(typesPath, originalTypes, 'utf8');
    writeFileSync(servicePath, originalService, 'utf8');

    const checkpointer = new WorkspaceCheckpointer();
    const plan = new SandboxExecutor(checkpointer).prepareExecution({
      command: 'npm test', workspaceDir, scratchDir, bypassSandbox: true, bypassApproved: true,
      approvedPrefixes: ['npm test'], turnId: 'turn-e2e-1', sessionNodeId: 'node-sandbox-1',
      sourceEnv: { PATH: process.env.PATH, GEMINI_API_KEY: 'AIza-secret', ANTHROPIC_API_KEY: 'sk-ant-secret', SAFE_MODE: '1' },
    });
    assert.equal(plan.networkAllowed, true);
    assert.equal(plan.cleanEnv.GEMINI_API_KEY, undefined);
    assert.equal(plan.cleanEnv.ANTHROPIC_API_KEY, undefined);
    assert.equal(plan.cleanEnv.SAFE_MODE, '1');
    assert.equal(plan.cleanEnv.MATRIX_SESSION_NODE_ID, 'node-sandbox-1');

    writeFileSync(servicePath, 'CORRUPTED_BYTES', 'utf8');
    rmSync(typesPath);
    const roguePath = path.join(workspaceDir, 'src', 'rogue.ts');
    writeFileSync(roguePath, 'export const evil = true;', 'utf8');

    const t0 = performance.now();
    const rollback = checkpointer.rollbackToCheckpoint(workspaceDir, plan.checkpoint.checkpointId);
    const elapsedMs = performance.now() - t0;
    assert.equal(rollback.restoredFiles, 2);
    assert.equal(rollback.removedFiles, 1);
    assert.equal(readFileSync(servicePath, 'utf8'), originalService);
    assert.equal(readFileSync(typesPath, 'utf8'), originalTypes);
    assert.equal(existsSync(roguePath), false);
    assert.ok(elapsedMs < 250, `Expected fast rollback, got ${elapsedMs.toFixed(1)}ms`);

    const reconciler = new SwarmMergeReconciler();
    const contractLock = reconciler.lockSharedContracts('feat-swarm', { 'src/types.ts': originalTypes });
    const baseFiles = { 'src/types.ts': originalTypes, 'src/service.ts': originalService };
    const geminiService = originalService.replace('SERVICE_VERSION = 1', 'SERVICE_VERSION = 2');
    const claudeService = originalService.replace('"bottom-base"', '"bottom-claude"');

    const cleanReport = await reconciler.performTrialMerge({
      scopeId: 'feat-swarm', baseFiles, contractLock,
      branches: [
        { nodeId: 'node-gemini', modelId: 'gemini-2.5-pro', files: { 'src/types.ts': originalTypes, 'src/service.ts': geminiService } },
        { nodeId: 'node-claude', modelId: 'claude-sonnet-4', files: { 'src/types.ts': originalTypes, 'src/service.ts': claudeService } },
      ],
    });
    assert.equal(cleanReport.clean, true);
    assert.equal(cleanReport.conflicts.length, 0);
    assert.match(cleanReport.mergedFiles['src/service.ts'], /SERVICE_VERSION = 2/);
    assert.match(cleanReport.mergedFiles['src/service.ts'], /"bottom-claude"/);

    const conflictReport = await reconciler.performTrialMerge({
      scopeId: 'feat-swarm', baseFiles, contractLock,
      branches: [
        { nodeId: 'node-gemini', modelId: 'gemini-2.5-pro', files: { 'src/types.ts': originalTypes, 'src/service.ts': geminiService } },
        { nodeId: 'node-claude', modelId: 'claude-sonnet-4', files: { 'src/types.ts': 'export interface ServiceConfig { retries: string; }\n', 'src/service.ts': claudeService } },
      ],
    });
    assert.equal(conflictReport.clean, false);
    assert.equal(conflictReport.conflicts[0]?.reason, 'CONTRACT_LOCK_VIOLATION');
    assert.equal(conflictReport.recommendedResolutionNode?.nodeType, 'MERGE_RESOLUTION');
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('Scenario 2: Full E2E provenance pipeline (vcs-provenance -> storage -> desktop -> cli)', async () => {
  const db = new MatrixDatabase(':memory:');
  try {
    applyMigrations(db);
    const keysRepo = new ApiKeysRepository(db);
    const usageRepo = new UsageLedgerRepository(db);
    const provRepo = new ProvenanceRepository(db);
    const enclave = new VaultEnclave('e2e-test-master-secret');

    const keys: ApiKeyRecord[] = [
      { id: 'key-gem', provider: 'gemini', label: 'Gemini Key', encryptedKey: enclave.encryptSecret('AIza-test-9f2a'), keyHint: extractKeyHint('AIza-test-9f2a'), alertThresholdPct: 0.8, hardStopOnLimit: true, status: 'ACTIVE', createdAt: '2026-11-18T09:00:00.000Z' },
      { id: 'key-cla', provider: 'anthropic', label: 'Claude Key', encryptedKey: enclave.encryptSecret('sk-ant-test-4b1c'), keyHint: extractKeyHint('sk-ant-test-4b1c'), alertThresholdPct: 0.8, hardStopOnLimit: true, status: 'ACTIVE', createdAt: '2026-11-18T09:00:00.000Z' },
    ];
    for (const k of keys) keysRepo.upsertKey(k);
    enclave.destroy();

    const baseUsage = {
      timestamp: '2026-11-18T10:00:00.000Z', dateDay: '2026-11-18', dateMonth: '2026-11',
      projectId: 'proj-e2e', wasModelSwapped: false, role: 'coder' as const,
      cachedReadTokens: 100, cachedWriteTokens: 0, reasoningTokens: 50, latencyMs: 420, wasDeadEnd: false,
    };
    const usageEntries: UsageLedgerRecord[] = [
      { ...baseUsage, id: 'u-1', conversationNodeId: 'node-gem', apiKeyId: 'key-gem', provider: 'gemini', requestedModelId: 'gemini-2.5-pro', modelId: 'gemini-2.5-pro', inputTokens: 400, outputTokens: 200, totalTokens: 750, costUsd: 0.012 },
      { ...baseUsage, id: 'u-2', conversationNodeId: 'node-cla', apiKeyId: 'key-cla', provider: 'anthropic', requestedModelId: 'claude-sonnet-4', modelId: 'claude-sonnet-4', inputTokens: 600, outputTokens: 300, totalTokens: 1050, costUsd: 0.024 },
    ];
    for (const row of usageEntries) usageRepo.recordUsage(row);

    const initialEngine = [
      'export function computeScore(value: number): number {', '  const doubled = value * 2;',
      '  const bounded = Math.max(0, doubled);', '  return bounded;', '}',
      'export function formatScore(score: number): string {', '  const prefix = "score";',
      '  const label = `${prefix}: ${score}`;', '  return label;', '}',
    ].join('\n');

    const gemSpan = createProvenanceSpansFromEdit({
      idPrefix: 'gem', projectId: 'proj-e2e', conversationNodeId: 'node-gem', turnId: 't-1',
      filePath: 'src/engine.ts', startLine: 1, endLine: 5, fileContent: initialEngine, authorType: 'LLM',
      provider: 'gemini', requestedModelId: 'gemini-2.5-pro', modelId: 'gemini-2.5-pro', apiKeyId: 'key-gem',
      memoryNodeIds: ['adr-01'], costUsd: 0.012, createdAt: '2026-11-18T10:00:00.000Z',
    });
    const claSpan = createProvenanceSpansFromEdit({
      idPrefix: 'cla', projectId: 'proj-e2e', conversationNodeId: 'node-cla', turnId: 't-2',
      filePath: 'src/engine.ts', startLine: 6, endLine: 10, fileContent: initialEngine, authorType: 'LLM',
      provider: 'anthropic', requestedModelId: 'claude-sonnet-4', modelId: 'claude-sonnet-4', apiKeyId: 'key-cla',
      memoryNodeIds: ['adr-01'], costUsd: 0.024, createdAt: '2026-11-18T10:01:00.000Z',
    });

    const editedEngine = [
      "import { clamp } from './math.ts';", "import { format } from './fmt.ts';", '// human imports added above',
      ...initialEngine.split('\n').slice(0, 6), '  const prefix = "final";', ...initialEngine.split('\n').slice(7),
    ].join('\n');

    for (const span of reconcileSpansAfterFileEdit([gemSpan, claSpan], editedEngine, { authorType: 'HUMAN', turnId: 't-human' })) {
      provRepo.insertSpan(span);
    }

    const activeSpans = provRepo.getFileSpans('proj-e2e', 'src/engine.ts');
    const allSpans = provRepo.listProjectSpans('proj-e2e');
    const usageRows = usageRepo.listUsageByProject('proj-e2e');

    const gutter = buildMonacoBlameGutter({ filePath: 'src/engine.ts', totalLines: editedEngine.split('\n').length, spans: activeSpans, adrTitlesById: { 'adr-01': 'ADR-01 Engine Contract' } });
    const gemInspect = gutter.inspectLine(5);
    assert.equal(gemInspect?.modelId, 'gemini-2.5-pro');
    assert.equal(gemInspect?.costUsd, 0.012);
    assert.deepEqual(gemInspect?.dagJumpTarget, { nodeId: 'node-gem' });
    assert.deepEqual(gemInspect?.linkedAdrs, [{ id: 'adr-01', title: 'ADR-01 Engine Contract' }]);
    assert.equal(gutter.inspectLine(10)?.authorType, 'HUMAN');

    const treemap = buildRepositoryProvenanceTreemap(allSpans);
    assert.equal(treemap.totalLines, 13);
    assert.equal(treemap.directories[0]?.files[0]?.dominantModelId, 'gemini-2.5-pro');
    assert.equal(treemap.modelShares.find((m) => m.modelId === 'gemini-2.5-pro')?.sharePct, 38.46);

    const finops = buildFinOpsDashboardViewModel({ keys: keysRepo.listKeys(), usageRows, provenanceSpans: allSpans, dateDay: '2026-11-18', dateMonth: '2026-11' });
    assert.equal(finops.totals.dailySpendUsd, 0.036);
    const claudeRoi = finops.efficiencyScatter.find((r) => r.modelId === 'claude-sonnet-4');
    assert.equal(claudeRoi?.survivingLines, 4);
    assert.equal(claudeRoi?.totalGeneratedLines, 5);
    assert.equal(claudeRoi?.survivalRate, 0.8);

    const cliCtx = { projectId: 'proj-e2e', readFile: async () => editedEngine, loadSpans: async () => allSpans, loadUsage: async () => usageRows };
    const blameRes = await executeMatrixCli(['blame', 'src/engine.ts'], cliCtx);
    const statsRes = await executeMatrixCli(['stats'], cliCtx);
    assert.equal(blameRes.exitCode, 0);
    assert.match(blameRes.stdout, /gemini-2\.5-pro[\s\S]*claude-sonnet-4/);
    assert.match(blameRes.stdout, /node-gem/);
    assert.equal(statsRes.exitCode, 0);
    assert.match(statsRes.stdout, /Total Tracked Lines: 13/);
    assert.match(statsRes.stdout, /38\.46%/);
    assert.match(statsRes.stdout, /80\.0%/);
  } finally {
    db.close();
  }
});
