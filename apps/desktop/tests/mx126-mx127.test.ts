/**
 * @fileoverview Tests for MX-126 (transcript delta pruning on load) and
 * MX-127 (multi-API-key model discovery, node key persistence, and exact key routing).
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { listAvailableModels } from '../src/server/registry/model-discovery.helper.ts';
import { resolveRunnerAdapter } from '../src/server/turns/turn-runner-helpers.ts';
import { bootstrapWorkspaceControlPlane } from '../src/server/workspace/workspace-bootstrap.ts';
import { CustomizationsScanner } from '../src/server/customizations/customizations-scanner.ts';
import { RulesManagerService } from '../src/server/customizations/rules-manager-service.ts';
import { addUsageSample, computeTurnUsageSummary, createUsageAccumulator, recordTurnUsageLedger } from '../src/server/turns/context/turn-usage-recorder.ts';
import { groupModelsByKey } from '../src/ui/components/llm/llm-switcher-menu.js';
import { getStateMeta } from '../src/ui/components/core/state-registry.js';
import { buildFinOpsDashboardViewModel } from '../src/features/dashboard/finops-dashboard.vm.ts';

describe('MX-126 & MX-127: Transcript Optimization & Multi-API-Key Routing', () => {
  it('MX-126: listNodeTranscript omits redundant delta rows for completed turns while preserving tool/status and streaming deltas', async () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), 'matrix-mx126-'));
    const globalDb = path.join(ws, '.matrix', 'global-test.db');
    const cp = await bootstrapWorkspaceControlPlane({ workspaceDir: ws, globalDbPath: globalDb });
    try {
      const rt = cp.resolveRuntime();
      const nodeId = 'node-mx126';
      rt.dagRepo.createNode({
        id: nodeId, projectId: cp.projectId, nodeType: 'IMPLEMENTATION', title: 'MX-126', role: 'coder',
        activeProvider: 'gemini', activeModelId: 'gemini-2.5-flash', memoryNodeIds: [], status: 'COMPLETED', createdAt: new Date().toISOString(),
      });

      const doneTurn = rt.turnsRepo.createTurn({
        projectId: cp.projectId, conversationNodeId: nodeId, role: 'assistant', provider: 'gemini', modelId: 'gemini-2.5-flash',
        content: 'Final consolidated reply', reasoningText: 'Consolidated thought', status: 'COMPLETED',
      });
      rt.turnsRepo.appendEvent({ turnId: doneTurn.id, seq: 1, eventType: 'thought_delta', payload: { text: 'Consolidated ' } });
      rt.turnsRepo.appendEvent({ turnId: doneTurn.id, seq: 2, eventType: 'tool_start', toolName: 'read_file', payload: { callId: 'c1', toolName: 'read_file' } });
      rt.turnsRepo.appendEvent({ turnId: doneTurn.id, seq: 3, eventType: 'assistant_delta', payload: { text: 'Final ' } });
      rt.turnsRepo.appendEvent({ turnId: doneTurn.id, seq: 4, eventType: 'status', payload: { state: 'CONTEXT_USAGE', promptTokens: 500 } });

      const liveTurn = rt.turnsRepo.createTurn({
        projectId: cp.projectId, conversationNodeId: nodeId, role: 'assistant', provider: 'gemini', modelId: 'gemini-2.5-flash',
        content: '', reasoningText: '', status: 'STREAMING',
      });
      rt.turnsRepo.appendEvent({ turnId: liveTurn.id, seq: 1, eventType: 'thought_delta', payload: { text: 'Live thought...' } });
      rt.turnsRepo.appendEvent({ turnId: liveTurn.id, seq: 2, eventType: 'assistant_delta', payload: { text: 'Live text...' } });

      const tx = rt.turnsRepo.listNodeTranscript(nodeId, { skipConsolidatedDeltas: true });
      assert.equal(tx.length, 2);
      assert.deepEqual(tx[0]?.events?.map((e) => e.eventType), ['tool_start', 'status']);
      assert.deepEqual(tx[1]?.events?.map((e) => e.eventType), ['thought_delta', 'assistant_delta']);
    } finally {
      cp.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('MX-127: listAvailableModels distinguishes multiple keys per provider and persists/routes activeApiKeyId', async () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), 'matrix-mx127-'));
    const globalDb = path.join(ws, '.matrix', 'global-test.db');
    const cp = await bootstrapWorkspaceControlPlane({ workspaceDir: ws, globalDbPath: globalDb });
    try {
      const rt = cp.resolveRuntime();
      await cp.router.handle('vault:storeKey', { id: 'key-or-free', provider: 'openrouter', label: 'OR Free', plaintextKey: 'sk-or-free-1111', isFreeTier: true });
      await cp.router.handle('vault:storeKey', { id: 'key-or-paid', provider: 'openrouter', label: 'OR Paid', plaintextKey: 'sk-or-paid-2222', isFreeTier: false });

      const now = new Date().toISOString();
      rt.keysRepo.upsertDiscoveredModel(
        { id: 'disc-free-ds', apiKeyId: 'key-or-free', provider: 'openrouter', modelId: 'deepseek/deepseek-v4.1-flash-1214', displayName: 'DeepSeek v4.1 Flash', contextWindow: 131072, supportsTools: true, supportsThinking: true, supportsCaching: false, supportsVision: false, isLoadedInVram: false, inputCostPer1mUsd: 0, outputCostPer1mUsd: 0, cachedReadCostPer1mUsd: 0, isVisible: true, lastDiscoveredAt: now },
      );
      rt.keysRepo.upsertDiscoveredModel(
        { id: 'disc-paid-ds', apiKeyId: 'key-or-paid', provider: 'openrouter', modelId: 'deepseek/deepseek-v4.1-flash-1214', displayName: 'DeepSeek v4.1 Flash', contextWindow: 131072, supportsTools: true, supportsThinking: true, supportsCaching: false, supportsVision: false, isLoadedInVram: false, inputCostPer1mUsd: 0.5, outputCostPer1mUsd: 1.5, cachedReadCostPer1mUsd: 0.05, isVisible: true, lastDiscoveredAt: now },
      );

      const available = await listAvailableModels(rt.keysRepo, 'http://127.0.0.1:1', { modelThinkingDefaults: {} });
      assert.equal(available.some((m) => m.provider === 'gemini'), false);
      assert.equal(available.some((m) => m.provider === 'anthropic'), false);
      assert.equal(available.some((m) => m.provider === 'ollama' || m.provider === 'vllm'), false);
      const dsEntries = available.filter((m) => m.provider === 'openrouter' && m.modelId === 'deepseek/deepseek-v4.1-flash-1214');
      assert.equal(dsEntries.length, 2);
      const freeEntry = dsEntries.find((m) => m.apiKeyId === 'key-or-free');
      const paidEntry = dsEntries.find((m) => m.apiKeyId === 'key-or-paid');
      assert.equal(freeEntry?.keyLabel, 'OR Free');
      assert.equal(freeEntry?.isFreeTier, true);
      assert.equal(paidEntry?.keyLabel, 'OR Paid');
      assert.equal(paidEntry?.isFreeTier, false);

      // Persisting node activeApiKeyId and routing to the selected key
      const nodeId = 'node-mx127';
      rt.dagRepo.createNode({
        id: nodeId, projectId: cp.projectId, nodeType: 'IMPLEMENTATION', title: 'MX-127', role: 'coder',
        activeProvider: 'openrouter', activeModelId: 'deepseek/deepseek-v4.1-flash-1214', activeApiKeyId: 'key-or-free',
        memoryNodeIds: [], status: 'IDLE', createdAt: now,
      });
      await cp.router.handle('conversation:updateNode', { nodeId, provider: 'openrouter', modelId: 'deepseek/deepseek-v4.1-flash-1214', apiKeyId: 'key-or-paid' });
      const updated = rt.dagRepo.getNode(nodeId);
      assert.equal(updated?.activeApiKeyId, 'key-or-paid');

      const resolved = await resolveRunnerAdapter({
        provider: 'openrouter',
        keysRepo: rt.keysRepo,
        enclave: rt.enclave,
        localRuntimeUrls: {},
        activeApiKeyId: updated?.activeApiKeyId,
      });
      assert.equal(resolved.apiKeyId, 'key-or-paid');
      assert.equal(resolved.isFreeTier, false);
    } finally {
      cp.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('MX-127 UI: groupModelsByKey partitions provider models into sorted per-API-key divisions', () => {
    const groups = groupModelsByKey([
      { provider: 'openrouter', modelId: 'deepseek/deepseek-v4.1-flash-1214', apiKeyId: 'k-paid', keyLabel: 'Openrouter paid', keyHint: '...ff1c', isFreeTier: false },
      { provider: 'openrouter', modelId: 'local/fallback', apiKeyId: '', keyLabel: '', keyHint: '', isFreeTier: false },
      { provider: 'openrouter', modelId: 'deepseek/deepseek-v4.1-flash-1214', apiKeyId: 'k-free', keyLabel: 'Openrouter free', keyHint: '...ad4a', isFreeTier: true },
      { provider: 'openrouter', modelId: 'qwen/qwen4-35b-a3b', apiKeyId: 'k-free', keyLabel: 'Openrouter free', keyHint: '...ad4a', isFreeTier: true },
    ]);

    assert.equal(groups.length, 3);
    assert.deepEqual(groups.map((g) => g.keyId), ['k-free', 'k-paid', '']);
    assert.equal(groups[0].keyLabel, 'Openrouter free');
    assert.equal(groups[0].keyHint, '...ad4a');
    assert.equal(groups[0].isFreeTier, true);
    assert.equal(groups[0].models.length, 2);

    assert.equal(groups[1].keyLabel, 'Openrouter paid');
    assert.equal(groups[1].keyHint, '...ff1c');
    assert.equal(groups[1].isFreeTier, false);
    assert.equal(groups[1].models.length, 1);
    assert.equal(groups[1].models[0].modelId, 'deepseek/deepseek-v4.1-flash-1214');
  });

  it('Background tasks UI: getStateMeta maps killed, stopped, and aborted to Stopped instead of Queued', () => {
    for (const raw of ['killed', 'KILLED', 'stopped', 'aborted']) {
      const meta = getStateMeta(raw);
      assert.equal(meta.key, 'stopped');
      assert.equal(meta.label, 'Stopped');
      assert.equal(meta.icon, 'stop');
      assert.equal(meta.tone, 'muted');
    }
  });

  it('Telemetry: computeTurnUsageSummary honors exactCost > 0 on free-tier keys while keeping $0 when exactCost is 0', () => {
    const paidOnFreeKey = createUsageAccumulator('deepseek/deepseek-v4.1-flash-1214');
    addUsageSample(paidOnFreeKey, { inputTokens: 30000, cachedReadTokens: 80000, outputTokens: 4000, totalTokens: 114000, exactCostUsd: 0.00333 });
    const paidSummary = computeTurnUsageSummary(paidOnFreeKey, { provider: 'openrouter', apiKeyId: 'key-free', isFreeTier: true });
    assert.equal(paidSummary.costUsd, 0.00333);
    assert.ok(paidSummary.inputCostUsd + paidSummary.outputCostUsd > 0);

    const genuinelyFree = createUsageAccumulator('baidu/ernie-5.5-flash-preview:free');
    addUsageSample(genuinelyFree, { inputTokens: 1000, outputTokens: 200, totalTokens: 1200, exactCostUsd: 0 });
    const freeSummary = computeTurnUsageSummary(genuinelyFree, { provider: 'openrouter', apiKeyId: 'key-free', isFreeTier: true });
    assert.equal(freeSummary.costUsd, 0);
  });

  it('Telemetry: orchestrator turns log unique ledger rows per turnId', async () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), 'matrix-telemetry-'));
    const globalDb = path.join(ws, '.matrix', 'global-test.db');
    const cp = await bootstrapWorkspaceControlPlane({ workspaceDir: ws, globalDbPath: globalDb });
    try {
      const rt = cp.resolveRuntime();
      const nodeId = 'node-telemetry';
      rt.dagRepo.createNode({
        id: nodeId, projectId: cp.projectId, nodeType: 'IMPLEMENTATION', title: 'Telemetry', role: 'coder',
        activeProvider: 'openrouter', activeModelId: 'deepseek/deepseek-v4.1-flash-1214', memoryNodeIds: [], status: 'IDLE', createdAt: new Date().toISOString(),
      });

      const target: any = {
        ws: { projectId: cp.projectId, usageRepo: rt.usageRepo },
        node: { id: nodeId, orchestrateEnabled: true },
        title: 'Telemetry', provider: 'openrouter', modelId: 'openai/gpt-6.3-astra',
      };
      const sum = (cost: number, tok: number) => ({ totalTokens: tok, promptTokens: tok - 20, completionTokens: 20, costUsd: cost, inputCostUsd: cost * 0.6, outputCostUsd: cost * 0.4, resolvedModel: 'openai/gpt-6.3-astra' });
      const acc = createUsageAccumulator('openai/gpt-6.3-astra');
      recordTurnUsageLedger({ mode: 'project', target, turnId: 'orch-t1', apiKeyId: 'key-or-paid', role: 'orchestrator', acc, summary: sum(0.012, 600), status: 'COMPLETED', wasDeadEnd: false, latencyMs: 10, completedAt: new Date().toISOString(), globalRegistry: cp.globalRegistry });
      recordTurnUsageLedger({ mode: 'project', target, turnId: 'orch-t2', apiKeyId: 'key-or-paid', role: 'orchestrator', acc, summary: sum(0.015, 820), status: 'FAILED', wasDeadEnd: true, latencyMs: 10, completedAt: new Date().toISOString(), globalRegistry: cp.globalRegistry });

      const rows = rt.usageRepo.listUsageByProject(cp.projectId);
      assert.equal(rows.length, 2);
      assert.equal(rows.filter((r) => r.role === 'orchestrator').length, 2);
      const totalCost = rows.reduce((s, r) => s + r.costUsd, 0);
      assert.ok(Math.abs(totalCost - 0.027) < 1e-6);
    } finally {
      cp.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('FinOps: buildFinOpsDashboardViewModel emits read-only historical cards for removed keys with period usage', () => {
    const vm = buildFinOpsDashboardViewModel({
      keys: [
        {
          id: 'key-openrouter-active',
          provider: 'openrouter',
          label: 'Openrouter paid',
          keyHint: '...ff1c',
          encryptedKey: '',
          status: 'ACTIVE',
          alertThresholdPct: 0.8,
          hardStopOnLimit: false,
          isFreeTier: false,
          createdAt: '2026-12-01T00:00:00.000Z',
        },
      ],
      usageRows: [
        {
          id: 'u-removed',
          timestamp: '2026-12-15T08:26:06.038Z',
          dateDay: '2026-12-15',
          dateMonth: '2026-12',
          projectId: 'p1',
          conversationNodeId: 'n1',
          apiKeyId: 'key-openrouter-mwqqj13t',
          provider: 'openrouter',
          requestedModelId: 'deepseek/deepseek-v4.1-flash-1214',
          modelId: 'deepseek/deepseek-v4.1-flash-1214',
          wasModelSwapped: false,
          role: 'coder',
          inputTokens: 1000,
          outputTokens: 500,
          cachedReadTokens: 2000,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 3500,
          inputCostUsd: 0.01,
          outputCostUsd: 0.02,
          costUsd: 0.03,
          latencyMs: 500,
          wasDeadEnd: false,
        },
        {
          id: 'u-removed-old-month',
          timestamp: '2026-11-15T08:26:06.038Z',
          dateDay: '2026-11-15',
          dateMonth: '2026-11',
          projectId: 'p1',
          conversationNodeId: 'n1',
          apiKeyId: 'key-openrouter-old-zero',
          provider: 'openrouter',
          requestedModelId: 'deepseek/deepseek-v4.1-flash-1214',
          modelId: 'deepseek/deepseek-v4.1-flash-1214',
          wasModelSwapped: false,
          role: 'coder',
          inputTokens: 100,
          outputTokens: 50,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 150,
          costUsd: 0.01,
          latencyMs: 100,
          wasDeadEnd: false,
        },
      ],
      provenanceSpans: [],
      dateDay: '2026-12-15',
      dateMonth: '2026-12',
    });

    assert.equal(vm.keyCards.length, 2);
    const removed = vm.keyCards.find((c) => c.key.id === 'key-openrouter-mwqqj13t');
    assert.ok(removed);
    assert.equal(removed.isHistoricalOnly, true);
    assert.equal(removed.key.provider, 'openrouter');
    assert.equal(removed.key.status, 'REVOKED');
    assert.equal(removed.key.label, 'Removed / Revoked Key');
    assert.equal(removed.dailySpendUsd, 0.03);
    assert.equal(removed.monthlySpendUsd, 0.03);
    assert.equal(removed.dailyTokens, 3500);
    assert.equal(removed.monthlyTokens, 3500);
    assert.equal(vm.keyCards.find((c) => c.key.id === 'key-openrouter-old-zero'), undefined);
  });
});
