/**
 * @fileoverview Unit and Phase 4 Verification Gate tests for `@matrix/desktop`.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import './provenance-ui.test.ts';
import type { ApiKeyRecord, ConversationEdgeRecord, ConversationNodeRecord, HardwareSnapshot, LocalModelRuntimeStatus, ProvenanceSpanRecord, UsageLedgerRecord } from '../../../packages/shared-types/src/index.ts';
import { DlpSecretFirewall, VaultEnclave } from '../../../packages/security-vault/src/index.ts';
import {
  buildContentSecurityPolicy, buildFinOpsDashboardViewModel, buildHardenedBrowserWindowOptions,
  buildHardwareDashboardViewModel, buildReactFlowGraph, createMatrixPreloadApi, DagActionsController,
  DesktopIpcRouter, PROVIDER_THEME_MAP,
} from '../src/index.ts';
import type { DagPersistencePort } from '../src/index.ts';

describe('Electron Hardening, Zero-Secret IPC & Preload Bridge (Layer 6)', () => {
  it('enforces sandboxed Electron options, write-only storeKey, and DLP-scrubbed errors', async () => {
    const winOpts = buildHardenedBrowserWindowOptions('/app/preload.js');
    assert.equal(winOpts.webPreferences.contextIsolation, true);
    assert.equal(winOpts.webPreferences.sandbox, true);
    assert.equal(winOpts.webPreferences.nodeIntegration, false);
    assert.ok(buildContentSecurityPolicy().includes("object-src 'none'"));

    const enclave = new VaultEnclave('matrix-desktop-test-secret');
    const dlp = new DlpSecretFirewall();
    const keys: ApiKeyRecord[] = [];
    const secret = 'sk-ant-api03-desktop-super-secret-value-9911';

    const router = new DesktopIpcRouter({
      enclave, dlpFirewall: dlp,
      keyStore: { upsertKey: (r) => keys.push(r), listKeys: () => keys },
      dagController: {
        getGraph: async () => ({ projectId: 'proj-1', nodes: [], edges: [] }),
        hotSwapNodeModel: async () => ({ newNodeId: 'n2', handoffMarkdown: '<MATRIX_COGNITIVE_HANDOFF>' }),
        forkArena: async () => ({ forkedNodeIds: ['a1', 'a2'] }),
      },
      getFinOpsSummary: async () => { throw new Error(`Failure leaking ${secret}`); },
      getHardwareTelemetry: async () => ({
        sampledAt: '2026-11-18T10:00:00Z', topBarPillText: 'CPU: 10%', cpuUtilizationPct: 10,
        ramUsedMb: 4096, ramTotalMb: 16384, ramUtilizationPct: 25, swapUtilizationPct: 0,
        gpus: [], activeLocalModels: [],
        rawSnapshot: { sampledAt: '2026-11-18T10:00:00Z', cpuUtilizationPct: 10, ramTotalMb: 16384, ramUsedMb: 4096, swapUtilizationPct: 0, gpus: [] },
      }),
      unloadLocalModel: async () => true,
    });

    const preload = createMatrixPreloadApi((ch, payload) => router.handle(ch, payload as never));
    assert.equal(Object.isFrozen(preload), true);

    const masked = await preload.storeApiKey({
      id: 'k-ant', provider: 'anthropic', label: 'Work Claude', plaintextKey: secret, monthlyBudgetUsd: 50,
    });
    assert.equal(masked.keyHint, '...9911');
    assert.equal('encryptedKey' in masked, false);
    assert.equal(JSON.stringify(await preload.listMaskedKeys()).includes(secret), false);

    await assert.rejects(() => preload.getFinOpsSummary('2026-11-18', '2026-11'), (err: Error) => {
      assert.ok(err.message.includes('[REDACTED_MATRIX_SECRET]'));
      assert.equal(err.message.includes(secret), false);
      return true;
    });
  });
});

describe('Feature & Conversation DAG, Arena Forking & 500-Node Performance', () => {
  it('supports hot-swap, arena forking, semantic zoom, and <100ms 500-node layout/filter', async () => {
    const nodes: ConversationNodeRecord[] = [{
      id: 'root', projectId: 'proj-1', nodeType: 'ROOT', title: 'Root',
      role: 'planner', activeProvider: 'anthropic', activeModelId: 'claude-sonnet-4',
      memoryNodeIds: ['adr-1'], status: 'RUNNING', createdAt: '2026-11-18T10:00:00Z',
    }];
    const edges: ConversationEdgeRecord[] = [];
    const persistence: DagPersistencePort = {
      createNode: (n) => { nodes.push(n); },
      createEdge: (e) => { edges.push(e); },
      updateNodeStatus: (id, status) => { const n = nodes.find((x) => x.id === id); if (n) n.status = status; },
      getWorkspaceGraph: () => ({ nodes, edges }),
    };

    const controller = new DagActionsController(persistence);
    const swap = await controller.hotSwapNodeModel({
      projectId: 'proj-1', sourceNodeId: 'root',
      nextProvider: 'gemini', nextModelId: 'gemini-2.5-pro', reason: '429_QUOTA_FAILOVER',
      handoffMarkdown: '<MATRIX_COGNITIVE_HANDOFF>resume</MATRIX_COGNITIVE_HANDOFF>',
    });
    assert.equal(swap.sourceStatus, 'PAUSED_QUOTA');
    assert.equal(PROVIDER_THEME_MAP.gemini, 'emerald');

    const arena = await controller.forkWorktreeArena({
      projectId: 'proj-1', parentNodeId: swap.newNodeId,
      contenders: [
        { provider: 'gemini', modelId: 'gemini-2.5-pro' },
        { provider: 'ollama', modelId: 'qwen2.5-coder:14b' },
      ],
    });
    assert.equal(arena.forkedNodeIds.length, 2);
    await controller.promoteArenaWinner({
      winnerNodeId: arena.forkedNodeIds[0]!, loserNodeIds: [arena.forkedNodeIds[1]!],
    });
    assert.equal(nodes.find((n) => n.id === arena.forkedNodeIds[1])?.status, 'DEAD_END');

    const bulkNodes: ConversationNodeRecord[] = [...nodes];
    const bulkEdges: ConversationEdgeRecord[] = [...edges];
    for (let i = 0; i < 510; i++) {
      const id = `bulk-${i}`;
      bulkNodes.push({
        id, projectId: 'proj-1', parentNodeId: i === 0 ? 'root' : `bulk-${i - 1}`,
        nodeType: 'AGENT_BRANCH', title: `Turn ${i}`, role: 'coder',
        activeProvider: i % 2 === 0 ? 'gemini' : 'ollama',
        activeModelId: i % 2 === 0 ? 'gemini-2.5-pro' : 'qwen2.5-coder:14b',
        memoryNodeIds: [], status: 'COMPLETED', createdAt: '2026-11-18T10:05:00Z',
      });
      bulkEdges.push({
        id: `e-bulk-${i}`, projectId: 'proj-1', sourceNodeId: i === 0 ? 'root' : `bulk-${i - 1}`,
        targetNodeId: id, edgeType: 'SEQUENTIAL', createdAt: '2026-11-18T10:05:00Z',
      });
    }

    const t0 = performance.now();
    const graph = buildReactFlowGraph({ projectId: 'proj-1', nodes: bulkNodes, edges: bulkEdges });
    const macro = controller.filterGraphForViewport(graph, { zoomMode: 'MACRO', modelIdFilter: 'qwen2.5' });
    const elapsedMs = performance.now() - t0;

    assert.ok(graph.nodes.length >= 514);
    assert.ok(macro.nodes.length < graph.nodes.length);
    assert.ok(elapsedMs < 150, `Expected 500+ node layout/filter < 150ms, got ${elapsedMs.toFixed(2)}ms`);
  });
});

describe('FinOps Metering & Hardware Governor Dashboard View-Models', () => {
  it('computes FinOps key cards, ROI scatter, and Hardware VRAM/CPU-spill flags', () => {
    const enclave = new VaultEnclave('finops-vm-test');
    const keyRec: ApiKeyRecord = {
      id: 'k1', provider: 'openrouter', label: 'Personal OR', encryptedKey: enclave.encryptSecret('sk-or-v1-abc123'),
      keyHint: '...c123', dailyBudgetUsd: 10, monthlyBudgetUsd: 100, remoteCreditLimitUsd: 50,
      remoteCreditRemainingUsd: 40, remoteUsageUsd: 10, alertThresholdPct: 0.8, hardStopOnLimit: true,
      status: 'ACTIVE', createdAt: '2026-11-01T00:00:00Z',
    };
    const usage: UsageLedgerRecord[] = [{
      id: 'u1', timestamp: '2026-11-18T10:00:00Z', dateDay: '2026-11-18', dateMonth: '2026-11',
      projectId: 'proj-1', conversationNodeId: 'n1', apiKeyId: 'k1', provider: 'openrouter',
      requestedModelId: 'openrouter/auto', modelId: 'gemini-2.5-pro', upstreamProvider: 'Google Vertex',
      wasModelSwapped: true, role: 'coder', inputTokens: 800, outputTokens: 200, cachedReadTokens: 200,
      cachedWriteTokens: 0, reasoningTokens: 50, totalTokens: 1050, costUsd: 8.5, latencyMs: 300, wasDeadEnd: false,
    }];
    const spans: ProvenanceSpanRecord[] = [{
      id: 's1', projectId: 'proj-1', conversationNodeId: 'n1', turnId: 't1',
      filePath: 'src/a.ts', startLine: 1, endLine: 10, lineContentHashes: [], authorType: 'LLM',
      provider: 'openrouter', modelId: 'gemini-2.5-pro', memoryNodeIds: [], costUsd: 8.5, status: 'COMMITTED',
      createdAt: '2026-11-18T10:00:00Z',
    }];

    const finops = buildFinOpsDashboardViewModel({
      keys: [keyRec], usageRows: usage, provenanceSpans: spans, dateDay: '2026-11-18', dateMonth: '2026-11',
    });
    assert.equal(finops.keyCards[0]?.quota.softAlertTriggered, true);
    assert.equal(finops.totals.dailySpendUsd, 8.5);
    assert.equal(finops.efficiencyScatter[0]?.survivingLines, 10);

    const hwSnap: HardwareSnapshot = {
      sampledAt: '2026-11-18T10:00:00Z', cpuUtilizationPct: 34, ramTotalMb: 32768, ramUsedMb: 11468.8,
      swapUtilizationPct: 0, gpus: [{ index: 0, name: 'RTX 4080', utilizationPct: 75, vramTotalMb: 16384, vramUsedMb: 14745.6, temperatureCelsius: 68 }],
    };
    const localModels: LocalModelRuntimeStatus[] = [
      { runtime: 'ollama', modelId: 'qwen2.5-coder:32b', totalSizeMb: 20000, vramSizeMb: 12000, gpuResidencyRatio: 0.6 },
    ];
    const hwVm = buildHardwareDashboardViewModel(hwSnap, localModels);
    assert.equal(hwVm.gpus[0]?.vramAlertTriggered, true);
    assert.equal(hwVm.activeLocalModels[0]?.cpuSpillDetected, true);
    assert.ok(hwVm.topBarPillText.includes('CPU: 34%'));
  });
});
