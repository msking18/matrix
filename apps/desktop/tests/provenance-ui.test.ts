/**
 * @fileoverview Unit tests for Repository Provenance Treemap and Monaco Blame Gutter (Phase 5 Gate).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ConversationEdgeRecord, ConversationNodeRecord, ProvenanceSpanRecord, UsageLedgerRecord } from '../../../packages/shared-types/src/index.ts';
import {
  buildFinOpsDashboardViewModel, buildMonacoBlameGutter, buildReactFlowGraph,
  buildRepositoryProvenanceTreemap, DagActionsController,
} from '../src/index.ts';
import type { DagPersistencePort } from '../src/index.ts';

const SPANS: ProvenanceSpanRecord[] = [
  {
    id: 'span-gemini', projectId: 'proj-1', conversationNodeId: 'node-14',
    turnId: 'turn-1', filePath: 'src/auth/jwt.ts', startLine: 1, endLine: 30,
    astSymbolPath: 'JwtVerifier.verify', lineContentHashes: [], authorType: 'LLM',
    provider: 'openrouter', requestedModelId: 'anthropic/claude-sonnet-4', modelId: 'gemini-2.5-pro',
    upstreamProvider: 'Google Vertex', apiKeyId: 'k-or', memoryNodeIds: ['adr-eddsa'], costUsd: 0.0041,
    status: 'COMMITTED', createdAt: '2026-11-18T10:00:00Z',
  },
  {
    id: 'span-claude', projectId: 'proj-1', conversationNodeId: 'node-18',
    turnId: 'turn-2', filePath: 'src/ui/graph.ts', startLine: 1, endLine: 10,
    astSymbolPath: 'GraphView', lineContentHashes: [], authorType: 'LLM',
    provider: 'anthropic', requestedModelId: 'claude-sonnet-4', modelId: 'claude-sonnet-4',
    upstreamProvider: 'Anthropic', apiKeyId: 'k-ant', memoryNodeIds: [], costUsd: 0.012,
    status: 'DIRTY', createdAt: '2026-11-18T11:00:00Z',
  },
  {
    id: 'span-reverted', projectId: 'proj-1', conversationNodeId: 'node-12',
    turnId: 'turn-0', filePath: 'src/auth/jwt.ts', startLine: 1, endLine: 20,
    lineContentHashes: [], authorType: 'LLM', provider: 'openai', modelId: 'gpt-4.1',
    memoryNodeIds: [], costUsd: 0.05, status: 'REVERTED', createdAt: '2026-11-18T09:00:00Z',
  },
];

describe('Repository Provenance Treemap & Monaco Blame Gutter (F-13)', () => {
  it('computes directory/model treemap shares while ignoring reverted spans', () => {
    const treemap = buildRepositoryProvenanceTreemap(SPANS);
    assert.equal(treemap.totalLines, 40);
    assert.equal(treemap.directories.length, 2);
    assert.equal(treemap.directories[0]?.directory, 'src/auth');
    assert.equal(treemap.directories[0]?.dominantModelId, 'gemini-2.5-pro');
    assert.equal(treemap.directories[0]?.themeColor, 'indigo');
    assert.equal(treemap.modelShares[0]?.sharePct, 75);
  });

  it('Phase 5 Verification Gate: inspectLine jumps to exact DAG node, model ID, cost & ADR', () => {
    const gutter = buildMonacoBlameGutter({
      filePath: '.\\src\\auth\\jwt.ts',
      totalLines: 35,
      spans: SPANS,
      adrTitlesById: { 'adr-eddsa': 'ADR: Use EdDSA JWT Signing' },
    });
    assert.equal(gutter.decorations.length, 2);
    const popover = gutter.inspectLine(15);
    assert.ok(popover !== null);
    assert.equal(popover.modelId, 'gemini-2.5-pro');
    assert.equal(popover.wasSwapped, true);
    assert.equal(popover.costUsd, 0.0041);
    assert.deepEqual(popover.dagJumpTarget, { nodeId: 'node-14' });
    assert.deepEqual(popover.linkedAdrs, [{ id: 'adr-eddsa', title: 'ADR: Use EdDSA JWT Signing' }]);
    assert.equal(gutter.inspectLine(33), null);
  });

  it('deduplicates overlapping active spans in treemap while summing span costUsd once', () => {
    const overlapping: ProvenanceSpanRecord[] = [
      { ...SPANS[0]!, id: 's-old', startLine: 1, endLine: 20, modelId: 'gemini-2.5-pro', costUsd: 0.02, createdAt: '2026-11-18T10:00:00Z' },
      { ...SPANS[0]!, id: 's-new', startLine: 11, endLine: 25, provider: 'anthropic', modelId: 'claude-sonnet-4', costUsd: 0.03, createdAt: '2026-11-18T11:00:00Z' },
    ];
    const treemap = buildRepositoryProvenanceTreemap(overlapping);
    assert.equal(treemap.totalLines, 25);
    assert.equal(treemap.totalCostUsd, 0.05);
    assert.equal(treemap.directories[0]?.files[0]?.breakdownByModel['gemini-2.5-pro'], 10);
    assert.equal(treemap.directories[0]?.files[0]?.breakdownByModel['claude-sonnet-4'], 15);
  });

  it('isolates FinOps monthly totals, deadEndWasteUsd, and DAG cyclic/filtering edge cases', async () => {
    const baseUsage = (id: string, dateMonth: string, costUsd: number, wasDeadEnd: boolean): UsageLedgerRecord => ({
      id, timestamp: `${dateMonth}-10T10:00:00Z`, dateDay: `${dateMonth}-10`, dateMonth,
      projectId: 'p1', conversationNodeId: 'n1', apiKeyId: 'k1', provider: 'gemini',
      requestedModelId: 'gemini-2.5-pro', modelId: 'gemini-2.5-pro', wasModelSwapped: false, role: 'coder',
      inputTokens: 100, outputTokens: 50, cachedReadTokens: 50, cachedWriteTokens: 0, reasoningTokens: 10,
      totalTokens: 210, costUsd, latencyMs: 100, wasDeadEnd,
    });
    const finops = buildFinOpsDashboardViewModel({
      keys: [], provenanceSpans: [], dateDay: '2026-11-10', dateMonth: '2026-11',
      usageRows: [baseUsage('u-oct', '2026-10', 9.5, true), baseUsage('u-nov', '2026-11', 1.25, true)],
    });
    assert.equal(finops.totals.deadEndWasteUsd, 1.25);
    assert.equal(finops.tokenBreakdown.inputTokens, 100);
    assert.equal(finops.spendByConversation[0]?.spendUsd, 1.25);

    const nodes: ConversationNodeRecord[] = [
      { id: 'c1', projectId: 'p1', parentNodeId: 'c2', nodeType: 'AGENT_BRANCH', title: 'C1', role: 'coder', activeProvider: 'gemini', activeModelId: 'm', memoryNodeIds: [], status: 'IDLE', createdAt: '2026-11-18T00:00:00Z' },
      { id: 'c2', projectId: 'p1', parentNodeId: 'c1', nodeType: 'AGENT_BRANCH', title: 'C2', role: 'coder', activeProvider: 'gemini', activeModelId: 'm', memoryNodeIds: [], status: 'IDLE', createdAt: '2026-11-18T00:00:00Z' },
    ];
    const edges: ConversationEdgeRecord[] = [
      { id: 'e1', projectId: 'p1', sourceNodeId: 'c1', targetNodeId: 'c2', edgeType: 'SEQUENTIAL', createdAt: '2026-11-18T00:00:00Z' },
      { id: 'e2', projectId: 'p1', sourceNodeId: 'c2', targetNodeId: 'c1', edgeType: 'SEQUENTIAL', createdAt: '2026-11-18T00:00:00Z' },
    ];
    const graph = buildReactFlowGraph({
      projectId: 'p1', nodes, edges,
      usageRows: [{ ...baseUsage('u-other', '2026-11', 99, false), conversationNodeId: 'other-node' }],
    });
    assert.notEqual(graph.nodes.find((n) => n.id === 'c1')?.position.y, graph.nodes.find((n) => n.id === 'c2')?.position.y);
    assert.equal(graph.nodes.some((n) => n.id === 'f1' || n.type === 'FeatureEpicNode'), false);
    assert.equal(graph.nodes.length, 2);
    assert.equal(graph.nodes.find((n) => n.id === 'c1')?.position.y, 0);
    assert.equal(graph.nodes.find((n) => n.id === 'c1')?.data.costUsd, 0);

    const port: DagPersistencePort = { createNode: () => {}, createEdge: () => {}, updateNodeStatus: () => {}, getWorkspaceGraph: () => ({ nodes, edges }) };
    const ctrl = new DagActionsController(port);
    await assert.rejects(() => ctrl.hotSwapNodeModel({ projectId: 'p1', sourceNodeId: 'missing', nextProvider: 'gemini', nextModelId: 'm', reason: 'r', handoffMarkdown: 'h' }));
    const promo = await ctrl.promoteArenaWinner({ winnerNodeId: 'c1', loserNodeIds: ['c1', 'c2', 'c2'] });
    assert.deepEqual(promo.deadEndNodeIds, ['c2']);
  });
});
