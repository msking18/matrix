/** @fileoverview Unit tests for per-thread thinking/orchestrate persistence and two-tier Orchestrator planner pass. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { applyMigrations, DagRepository, MatrixDatabase, UsageLedgerRepository } from '../../../packages/storage/src/index.ts';
import { DlpSecretFirewall } from '../../../packages/security-vault/src/index.ts';
import { ProjectGraphService } from '../src/server/project/project-graph-service.ts';
import { QuickChatStore } from '../src/server/registry/quick-chat-store.ts';
import { resolveCoordinatorTurnConfig } from '../src/server/turns/guards/strict-coordinator.helper.ts';
import { recordTurnUsageLedger } from '../src/server/turns/context/turn-usage-recorder.ts';

test('conversation_nodes and quick_chat_conversations persist thinkingLevel and orchestrateEnabled', () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-persist-'));
  try {
    const db = new MatrixDatabase(join(dir, 'matrix.db'));
    applyMigrations(db);
    const dag = new DagRepository(db);
    const graph = new ProjectGraphService(join(dir, 'graph.json'));
    const { node } = graph.createConversationNode(dag, 'p1', {
      title: 'Flash Test', provider: 'gemini', modelId: 'gemini-3.8-flash', thinkingLevel: 'high', orchestrateEnabled: true,
    });
    assert.equal(dag.getNode(node.id)?.activeThinkingLevel, 'high');
    assert.equal(dag.getNode(node.id)?.orchestrateEnabled, true);

    graph.updateConversationNode(db, { nodeId: node.id, thinkingLevel: 'medium', orchestrateEnabled: false });
    assert.equal(dag.getNode(node.id)?.activeThinkingLevel, 'medium');
    assert.equal(dag.getNode(node.id)?.orchestrateEnabled, false);
    db.close();

    const impDb = new DatabaseSync(join(dir, 'global.db'));
    const imp = new QuickChatStore(impDb, join(dir, 'tmp'));
    const conv = imp.create({ title: 'Imp Flash', provider: 'gemini', modelId: 'gemini-3.8-flash', thinkingLevel: 'high', orchestrateEnabled: true });
    assert.equal(conv.thinkingLevel, 'high');
    assert.equal(conv.orchestrateEnabled, true);
    const updated = imp.update({ conversationId: conv.id, thinkingLevel: 'low', orchestrateEnabled: false });
    assert.equal(updated.thinkingLevel, 'low');
    assert.equal(updated.orchestrateEnabled, false);
    impDb.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore Windows temp handle lag */ }
  }
});

test('resolveCoordinatorTurnConfig activates distinct Orchestrator without overwriting Executor defaults', () => {
  const target: any = {
    scopeKey: 'project:ws1:n1', workspaceId: 'ws1', turnStore: {} as any, ws: null,
    title: 'Auth', role: 'coder', provider: 'gemini', modelId: 'gemini-3.8-flash', isTemporary: false,
    node: { orchestrateEnabled: true, activeApiKeyId: 'key-exec' },
  };
  const cfg = resolveCoordinatorTurnConfig({
    input: { mode: 'project', nodeId: 'n1', prompt: 'Refactor auth module', orchestrate: true },
    target,
    settings: { orchestration: { orchestrator: { provider: 'anthropic', modelId: 'claude-sonnet-4-5', thinkingLevel: 'high' } } } as any,
    fallbackThinkingLevel: 'medium',
  });
  assert.equal(cfg.isStrictCoordinator, true);
  assert.equal(cfg.activeProvider, 'anthropic');
  assert.equal(cfg.activeModelId, 'claude-sonnet-4-5');
  assert.equal(cfg.workerDefaultProvider, 'gemini');
  assert.equal(cfg.workerDefaultModelId, 'gemini-3.8-flash');
});

test('orchestrator coordinator and sub-agent worker record distinct usage_ledger rows for the same turnId', () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-orch-usage-'));
  try {
    const db = new MatrixDatabase(join(dir, 'matrix.db'));
    applyMigrations(db);
    const dag = new DagRepository(db);
    const usageRepo = new UsageLedgerRepository(db);
    const { node } = new ProjectGraphService(join(dir, 'graph.json')).createConversationNode(dag, 'p1', { title: 'Orch', provider: 'gemini', modelId: 'gemini-3.8-flash' });
    const target: any = { scopeKey: 'project:ws1:n1', workspaceId: 'ws1', ws: { projectId: 'p1', usageRepo }, node, title: 'Orch', role: 'coder', provider: 'gemini', modelId: 'gemini-3.8-flash', isTemporary: false };

    recordTurnUsageLedger({
      mode: 'project', target: { ...target, provider: 'anthropic', modelId: 'claude-sonnet-4-5' }, turnId: 'orch-turn-same', apiKeyId: null, role: 'orchestrator',
      acc: { inTok: 10, outTok: 5, cRead: 0, cWrite: 0, rTok: 0, exactCost: 0, samples: [], resolvedModel: 'claude-sonnet-4-5' } as any,
      summary: { totalTokens: 15, promptTokens: 10, completionTokens: 5, costUsd: 0, inputCostUsd: 0, outputCostUsd: 0, resolvedModel: 'claude-sonnet-4-5' },
      status: 'COMPLETED', wasDeadEnd: false, latencyMs: 10, completedAt: new Date().toISOString(), globalRegistry: {} as any,
    });
    recordTurnUsageLedger({
      mode: 'project', target, turnId: 'turn-same', apiKeyId: null, role: 'coder',
      acc: { inTok: 50, outTok: 20, cRead: 0, cWrite: 0, rTok: 0, exactCost: 0, samples: [], resolvedModel: 'gemini-3.8-flash' } as any,
      summary: { totalTokens: 70, promptTokens: 50, completionTokens: 20, costUsd: 0, inputCostUsd: 0, outputCostUsd: 0, resolvedModel: 'gemini-3.8-flash' },
      status: 'COMPLETED', wasDeadEnd: false, latencyMs: 10, completedAt: new Date().toISOString(), globalRegistry: {} as any,
    });

    const rows = usageRepo.listUsageByProject('p1');
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => r.role).sort(), ['coder', 'orchestrator']);
    db.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore Windows temp handle lag */ }
  }
});
