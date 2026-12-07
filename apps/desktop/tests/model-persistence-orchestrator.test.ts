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
import { ImpromptuStore } from '../src/server/registry/impromptu-store.ts';
import { runOrchestratorPlanPass } from '../src/server/turns/orchestrator-planner.helper.ts';
import { recordTurnUsageLedger } from '../src/server/turns/turn-usage-recorder.ts';

test('conversation_nodes and impromptu_conversations persist thinkingLevel and orchestrateEnabled', () => {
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
    const imp = new ImpromptuStore(impDb, join(dir, 'tmp'));
    const conv = imp.create({ title: 'Imp Flash', provider: 'gemini', modelId: 'gemini-3.8-flash', thinkingLevel: 'high', orchestrateEnabled: true });
    assert.equal(conv.thinkingLevel, 'high');
    assert.equal(conv.orchestrateEnabled, true);
    const updated = imp.update({ conversationId: conv.id, thinkingLevel: 'low', orchestrateEnabled: false });
    assert.equal(updated.thinkingLevel, 'low');
    assert.equal(updated.orchestrateEnabled, false);
    impDb.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runOrchestratorPlanPass invokes distinct Orchestrator model and injects plan into messages', async () => {
  const events: Array<{ type: string; payload: any }> = [];
  const recordedUsage: any[] = [];
  const messages: any[] = [{ role: 'user', content: 'Refactor auth module' }];
  const plan = await runOrchestratorPlanPass({
    input: { mode: 'project', nodeId: 'n1', prompt: 'Refactor auth module', orchestrate: true },
    target: {
      scopeKey: 'project:ws1:n1', workspaceId: 'ws1', turnStore: {} as any, ws: null,
      title: 'Auth', role: 'coder', provider: 'gemini', modelId: 'gemini-3.8-flash', isTemporary: false,
    },
    turnId: 'turn-1',
    thinkingLevel: 'medium',
    settings: { orchestration: { orchestrator: { provider: 'anthropic', modelId: 'claude-sonnet-4-5', thinkingLevel: 'high' } } } as any,
    messages,
    resolveAdapter: async (provider) => ({
      apiKeyId: 'key-1',
      adapter: {
        provider,
        chatStream: async function* () {
          yield { type: 'text', text: '1. Inspect auth.ts\n2. Extract token helper' };
          yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 } };
        },
      } as any,
    }),
    dlp: new DlpSecretFirewall(),
    sig: new AbortController().signal,
    emit: (type, payload) => events.push({ type, payload }),
    globalRegistry: { impromptu: { recordUsage: (u: any) => recordedUsage.push(u) } } as any,
  });

  assert.match(plan || '', /Inspect auth\.ts/);
  assert.equal(events[0]?.payload?.state, 'ORCHESTRATOR_PLANNING');
  assert.equal(events[1]?.payload?.state, 'ORCHESTRATOR_PLAN_READY');
  assert.equal(messages.length, 2);
  assert.match(messages[1].content, /ORCHESTRATOR PLAN \(anthropic\/claude-sonnet-4-5\)/);
});

test('orchestrator pass and active chat turn record distinct usage_ledger rows for the same turnId', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-orch-usage-'));
  try {
    const db = new MatrixDatabase(join(dir, 'matrix.db'));
    applyMigrations(db);
    const dag = new DagRepository(db);
    const usageRepo = new UsageLedgerRepository(db);
    const { node } = new ProjectGraphService(join(dir, 'graph.json')).createConversationNode(dag, 'p1', { title: 'Orch', provider: 'gemini', modelId: 'gemini-3.8-flash' });
    const target: any = { scopeKey: 'project:ws1:n1', workspaceId: 'ws1', ws: { projectId: 'p1', usageRepo }, node, title: 'Orch', role: 'coder', provider: 'gemini', modelId: 'gemini-3.8-flash', isTemporary: false };

    await runOrchestratorPlanPass({
      input: { mode: 'project', nodeId: node.id, prompt: 'Test', orchestrate: true },
      target, turnId: 'turn-same', thinkingLevel: 'low',
      settings: { orchestration: { orchestrator: { provider: 'anthropic', modelId: 'claude-sonnet-4-5', thinkingLevel: 'high' } } } as any,
      messages: [{ role: 'user', content: 'Test' }],
      resolveAdapter: async (provider) => ({ apiKeyId: null, adapter: { provider, chatStream: async function* () { yield { type: 'text', text: 'Plan' }; yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }; } } as any }),
      dlp: new DlpSecretFirewall(), sig: new AbortController().signal, emit: () => {}, globalRegistry: {} as any,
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
    rmSync(dir, { recursive: true, force: true });
  }
});
