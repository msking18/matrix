/**
 * @fileoverview Integration test suite for `@matrix/storage` covering PRAGMAs,
 * idempotent schema setup, transactions, and all repository CRUD/aggregation queries.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ApiKeysRepository,
  applyMigrations,
  DagRepository,
  MatrixDatabase,
  ProvenanceRepository,
  UsageLedgerRepository,
} from '../src/index.ts';
import './storage-edge.test.ts';
import './model-prefs-revert.test.ts';

test('MatrixDatabase enables WAL mode on file DB and idempotent migrations', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'matrix-storage-'));
  const db = new MatrixDatabase(join(tempRoot, 'nested', 'matrix.db'));
  try {
    assert.equal((db.raw.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode.toLowerCase(), 'wal');
    assert.equal((db.raw.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys, 1);
    assert.equal((db.raw.prepare('PRAGMA busy_timeout').get() as { timeout: number }).timeout, 5000);

    applyMigrations(db);
    applyMigrations(db);

    const names = (db.raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>).map((r) => r.name);
    for (const table of ['api_keys', 'conversation_edges', 'conversation_nodes', 'discovered_models', 'provenance_spans', 'usage_ledger']) {
      assert.ok(names.includes(table), `Missing table ${table}`);
    }
    assert.ok(!names.includes('features'), 'features table should be removed in v2');
  } finally {
    db.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('MatrixDatabase.transaction rolls back failures and isolates nested savepoints', () => {
  const db = new MatrixDatabase(':memory:');
  try {
    applyMigrations(db);
    const repo = new ApiKeysRepository(db);
    const baseKey = {
      id: 'k1', provider: 'gemini' as const, label: 'Primary', encryptedKey: new Uint8Array([1, 2, 3]),
      keyHint: '...1234', alertThresholdPct: 0.8, hardStopOnLimit: true, status: 'ACTIVE' as const, createdAt: '2026-11-18T00:00:00Z',
    };

    assert.throws(() => db.transaction(() => { repo.upsertKey(baseKey); throw new Error('abort outer'); }), /abort outer/);
    assert.equal(repo.getKeyById('k1'), null);

    db.transaction(() => {
      repo.upsertKey(baseKey);
      assert.throws(() => db.transaction(() => {
        repo.upsertKey({ ...baseKey, id: 'k2', label: 'Inner' });
        throw new Error('abort inner');
      }), /abort inner/);
    });
    assert.equal(repo.listKeys().length, 1);
    assert.equal(repo.getKeyById('k2'), null);
  } finally {
    db.close();
  }
});

test('ApiKeysRepository handles keys, remote sync, and discovered models', () => {
  const db = new MatrixDatabase(':memory:');
  try {
    applyMigrations(db);
    const repo = new ApiKeysRepository(db);
    repo.upsertKey({
      id: 'key-or', provider: 'openrouter', label: 'OR Key', encryptedKey: new Uint8Array([9, 8, 7]),
      keyHint: '...9f2a', dailyBudgetUsd: 10, monthlyBudgetUsd: 100, alertThresholdPct: 0.8,
      hardStopOnLimit: true, status: 'ACTIVE', createdAt: '2026-11-18T01:00:00Z',
    });
    repo.updateKeyStatus('key-or', 'COOLDOWN');
    repo.updateRemoteSync('key-or', { remoteCreditLimitUsd: 50, remoteCreditRemainingUsd: 42.5, remoteUsageUsd: 7.5, lastRemoteSyncAt: '2026-11-18T02:00:00Z' });
    repo.updateRemoteSync('key-or', { remoteCreditLimitUsd: null, lastRemoteSyncAt: '2026-11-18T03:00:00Z' });

    const loaded = repo.getKeyById('key-or');
    assert.ok(loaded);
    assert.equal(loaded.status, 'COOLDOWN');
    assert.equal(loaded.remoteCreditLimitUsd, null);
    assert.equal(loaded.remoteCreditRemainingUsd, 42.5);
    assert.deepEqual([...loaded.encryptedKey], [9, 8, 7]);

    repo.upsertDiscoveredModel({
      id: 'key-or::claude-sonnet-4', apiKeyId: 'key-or', provider: 'openrouter', modelId: 'claude-sonnet-4',
      displayName: 'Claude Sonnet 4', contextWindow: 200000, maxOutputTokens: 16384,
      supportsTools: true, supportsThinking: true, supportsCaching: true, supportsVision: true,
      isLoadedInVram: false, inputCostPer1mUsd: 3, outputCostPer1mUsd: 15, cachedReadCostPer1mUsd: 0.3,
      lastDiscoveredAt: '2026-11-18T02:00:00Z',
    });
    repo.upsertDiscoveredModel({
      id: 'local::ollama::qwen2.5-coder:14b', apiKeyId: null, provider: 'ollama', modelId: 'qwen2.5-coder:14b',
      displayName: 'Qwen 2.5 Coder 14B', contextWindow: 32768, supportsTools: true, supportsThinking: false,
      supportsCaching: false, supportsVision: false, quantization: 'Q4_K_M', estimatedVramMb: 9800,
      isLoadedInVram: true, inputCostPer1mUsd: 0, outputCostPer1mUsd: 0, cachedReadCostPer1mUsd: 0,
      lastDiscoveredAt: '2026-11-18T02:00:00Z',
    });
    assert.equal(repo.listDiscoveredModels({ apiKeyId: null }).length, 1);
    assert.equal(repo.listDiscoveredModels({ provider: 'openrouter' }).length, 1);
    assert.equal(repo.listDiscoveredModels().length, 2);
  } finally {
    db.close();
  }
});

test('UsageLedgerRepository records turns and computes period, feature, and model rollups', () => {
  const db = new MatrixDatabase(':memory:');
  try {
    applyMigrations(db);
    new ApiKeysRepository(db).upsertKey({
      id: 'k1', provider: 'gemini', label: 'Gem', encryptedKey: new Uint8Array([1]),
      keyHint: '...1111', alertThresholdPct: 0.8, hardStopOnLimit: true, status: 'ACTIVE', createdAt: '2026-11-18T00:00:00Z',
    });
    const ledger = new UsageLedgerRepository(db);
    ledger.recordUsage({
      id: 'u1', timestamp: '2026-11-18T10:00:00Z', dateDay: '2026-11-18', dateMonth: '2026-11',
      projectId: 'p1', conversationNodeId: 'n1', apiKeyId: 'k1', provider: 'gemini',
      requestedModelId: 'gemini-2.5-pro', modelId: 'gemini-2.5-pro', wasModelSwapped: false, role: 'coder',
      inputTokens: 1000, outputTokens: 500, cachedReadTokens: 200, cachedWriteTokens: 0, reasoningTokens: 100,
      totalTokens: 1500, costUsd: 0.25, latencyMs: 1200, wasDeadEnd: false,
    });
    ledger.recordUsage({
      id: 'u2', timestamp: '2026-11-17T10:00:00Z', dateDay: '2026-11-17', dateMonth: '2026-11',
      projectId: 'p1', conversationNodeId: 'n2', apiKeyId: 'k1', provider: 'gemini',
      requestedModelId: 'auto', modelId: 'gemini-2.5-pro', wasModelSwapped: true, role: 'reviewer',
      inputTokens: 800, outputTokens: 200, cachedReadTokens: 0, cachedWriteTokens: 0, reasoningTokens: 0,
      totalTokens: 1000, costUsd: 0.15, latencyMs: 800, wasDeadEnd: true,
    });

    assert.deepEqual(ledger.getKeyPeriodTotals('k1', '2026-11-18', '2026-11'), {
      dailySpendUsd: 0.25, monthlySpendUsd: 0.4, dailyTokens: 1500, monthlyTokens: 2500,
    });
    assert.deepEqual(ledger.getProjectConversationTotals('p1', 'n1'), [
      { conversationNodeId: 'n1', totalSpendUsd: 0.25, totalTokens: 1500, turnCount: 1, deadEndSpendUsd: 0 },
    ]);
    assert.deepEqual(ledger.getModelEfficiencyRollup('p1'), [
      { modelId: 'gemini-2.5-pro', totalSpendUsd: 0.4, totalTokens: 2500, turnCount: 2, deadEndSpendUsd: 0.15, avgLatencyMs: 1000 },
    ]);
    assert.equal(ledger.listUsageByProject('p1').length, 2);
  } finally {
    db.close();
  }
});

test('DagRepository and ProvenanceRepository persist graph state and active code attribution', () => {
  const db = new MatrixDatabase(':memory:');
  try {
    applyMigrations(db);
    const dag = new DagRepository(db);
    dag.createNode({ id: 'n1', projectId: 'p1', nodeType: 'ROOT', title: 'Root', role: 'planner', activeProvider: 'gemini', activeModelId: 'gemini-2.5-pro', memoryNodeIds: ['mem-1'], status: 'IDLE', createdAt: '2026-11-18T00:01:00Z' });
    dag.createNode({ id: 'n2', projectId: 'p1', parentNodeId: 'n1', nodeType: 'AGENT_BRANCH', title: 'Impl', role: 'coder', activeProvider: 'anthropic', activeModelId: 'claude-sonnet-4', memoryNodeIds: [], status: 'RUNNING', createdAt: '2026-11-18T00:02:00Z' });
    dag.updateNodeStatus('n2', 'PAUSED_QUOTA', { activeProvider: 'gemini', activeModelId: 'gemini-2.5-flash', cognitiveHandoffMd: '<MATRIX_COGNITIVE_HANDOFF/>', checkpointTreeHash: 'tree-abc' });
    dag.createEdge({ id: 'e1', projectId: 'p1', sourceNodeId: 'n1', targetNodeId: 'n2', edgeType: 'HOT_SWAP_HANDOFF', metadata: { reason: '429_QUOTA_FAILOVER' }, createdAt: '2026-11-18T00:03:00Z' });

    const graph = dag.getWorkspaceGraph('p1');
    assert.equal(graph.nodes.length, 2);
    assert.equal(graph.nodes[1]?.status, 'PAUSED_QUOTA');
    assert.equal(graph.nodes[1]?.checkpointTreeHash, 'tree-abc');
    assert.deepEqual(graph.edges[0]?.metadata, { reason: '429_QUOTA_FAILOVER' });
    assert.equal(dag.getWorkspaceGraph('missing').nodes.length, 0);

    const prov = new ProvenanceRepository(db);
    prov.insertSpan({ id: 's1', projectId: 'p1', conversationNodeId: 'n2', turnId: 't1', filePath: 'src/a.ts', startLine: 1, endLine: 10, lineContentHashes: ['h1'], authorType: 'LLM', provider: 'gemini', modelId: 'gemini-2.5-pro', memoryNodeIds: ['m1'], costUsd: 0.12, status: 'DIRTY', createdAt: '2026-11-18T00:04:00Z' });
    prov.insertSpan({ id: 's2', projectId: 'p1', conversationNodeId: 'n2', turnId: 't2', filePath: 'src/a.ts', startLine: 11, endLine: 15, lineContentHashes: ['h2'], authorType: 'HUMAN', memoryNodeIds: [], costUsd: 0, status: 'COMMITTED', vcsRevisionId: 'rev-1', createdAt: '2026-11-18T00:05:00Z' });
    prov.updateSpanStatus('s1', 'OVERWRITTEN');
    assert.equal(prov.getFileSpans('p1', 'src/a.ts').length, 1);
    assert.equal(prov.getFileSpans('p1', 'src/a.ts', true).length, 2);
    assert.equal(prov.listProjectSpans('p1').length, 2);
    assert.deepEqual(prov.getModelAttributionSummary('p1'), [
      { modelId: 'human', authorType: 'HUMAN', totalLines: 5, totalCostUsd: 0 },
    ]);
  } finally {
    db.close();
  }
});

test('ApiKeysRepository.pruneDiscoveredModelsForKey removes only stale rows for target key', () => {
  const db = new MatrixDatabase(':memory:');
  try {
    applyMigrations(db);
    const repo = new ApiKeysRepository(db);
    const mkKey = (id: string, provider: 'gemini' | 'openrouter') => ({
      id, provider, label: id, encryptedKey: new Uint8Array([1]), keyHint: '...1111',
      alertThresholdPct: 0.8, hardStopOnLimit: true, status: 'ACTIVE' as const, createdAt: '2026-12-26T00:00:00Z',
    });
    repo.upsertKey(mkKey('keyA', 'gemini'));
    repo.upsertKey(mkKey('keyB', 'openrouter'));
    const mkModel = (apiKeyId: string, provider: 'gemini' | 'openrouter', modelId: string, isVisible = true) => ({
      id: `${apiKeyId}::${modelId}`, apiKeyId, provider, modelId, displayName: modelId,
      contextWindow: 128000, supportsTools: true, supportsThinking: true, supportsCaching: true, supportsVision: true,
      isLoadedInVram: false, inputCostPer1mUsd: 0, outputCostPer1mUsd: 0, cachedReadCostPer1mUsd: 0,
      isVisible, lastDiscoveredAt: '2026-12-26T00:00:00Z',
    });
    repo.upsertDiscoveredModel(mkModel('keyA', 'gemini', 'gemini-2.5-pro', false));
    repo.upsertDiscoveredModel(mkModel('keyA', 'gemini', 'gemini-3-pro-image', true));
    repo.upsertDiscoveredModel(mkModel('keyB', 'openrouter', 'google/gemini-nano-banana-3', true));

    assert.equal(repo.pruneDiscoveredModelsForKey('keyA', []), 0);
    const removed = repo.pruneDiscoveredModelsForKey('keyA', ['keyA::gemini-2.5-pro']);
    assert.equal(removed, 1);

    const keyAModels = repo.listDiscoveredModelsByKey('keyA');
    assert.deepEqual(keyAModels.map((m) => m.modelId), ['gemini-2.5-pro']);
    assert.equal(keyAModels[0].isVisible, false);
    assert.deepEqual(repo.listDiscoveredModelsByKey('keyB').map((m) => m.modelId), ['google/gemini-nano-banana-3']);
  } finally {
    db.close();
  }
});
