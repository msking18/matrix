/**
 * @fileoverview Tests verifying exact multi-API-key (`apiKeyId`) propagation across
 * sub-agents, swarm workers, Quick Chat persistence, and Strict Coordinator.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { applyMigrations, MatrixDatabase, SwarmRepository } from '../../../packages/storage/src/index.ts';
import { DaemonEventBus } from '../src/server/daemon/daemon-event-bus.ts';
import { ProjectGraphService } from '../src/server/project/project-graph-service.ts';
import { QuickChatStore } from '../src/server/registry/quick-chat-store.ts';
import { resolveSubAgentModel, runSubAgentDelegation } from '../src/server/subagents/subagent-runner.ts';
import { SwarmOrchestrator } from '../src/server/swarm/swarm-orchestrator.ts';
import { resolveCoordinatorTurnConfig } from '../src/server/turns/guards/strict-coordinator.helper.ts';
import { resolveRunnerAdapter } from '../src/server/turns/turn-runner-helpers.ts';

describe('Multi-API-key routing propagation', () => {
  it('sub-agents preserve orchestration.subAgent.apiKeyId and fall back to parentTarget.apiKeyId on same provider', async () => {
    const withOverride = resolveSubAgentModel(
      { orchestration: { subAgent: { provider: 'openrouter', modelId: 'deepseek/deepseek-chat', apiKeyId: 'key-or-paid' } } },
      'coder',
      { provider: 'openrouter', modelId: 'parent/model', apiKeyId: 'key-or-free' },
    );
    assert.equal(withOverride.apiKeyId, 'key-or-paid');

    const sameProviderFallback = resolveSubAgentModel(
      { orchestration: { subAgent: { provider: 'openrouter', modelId: 'deepseek/deepseek-chat' } } },
      'coder',
      { provider: 'openrouter', modelId: 'parent/model', apiKeyId: 'key-or-paid' },
    );
    assert.equal(sameProviderFallback.apiKeyId, 'key-or-paid');

    const diffProviderNoLeak = resolveSubAgentModel(
      { orchestration: { subAgent: { provider: 'anthropic', modelId: 'claude-sonnet-4-5' } } },
      'coder',
      { provider: 'openrouter', modelId: 'parent/model', apiKeyId: 'key-or-paid' },
    );
    assert.equal(diffProviderNoLeak.apiKeyId, undefined);

    const seenKeys: Array<string | null | undefined> = [];
    const res = await runSubAgentDelegation({
      task: 'say ok',
      role: 'coder',
      depth: 0,
      parentTarget: { mode: 'project', projectId: 'p1', nodeId: 'n1', provider: 'openrouter', modelId: 'deepseek/deepseek-chat', apiKeyId: 'key-or-paid' },
      rt: { workspaceDir: os.tmpdir() },
      settings: { orchestration: { subAgent: { provider: 'openrouter', modelId: 'deepseek/deepseek-chat', apiKeyId: 'key-or-sub' } } },
      signal: new AbortController().signal,
      emitProgress: () => undefined,
      resolveAdapter: async (_p, activeApiKeyId) => {
        seenKeys.push(activeApiKeyId);
        return {
          apiKeyId: activeApiKeyId ?? null,
          adapter: {
            provider: 'openrouter',
            async *chatStream() {
              yield { type: 'text', text: 'ok' };
            },
          } as any,
        };
      },
      executeTool: async () => ({ output: 'ok' }),
    });
    assert.equal(res.ok, true);
    assert.deepEqual(seenKeys, ['key-or-sub']);
  });

  it('SwarmOrchestrator forwards defaultApiKeyId and per-worker apiKeyId to resolveAdapter', async () => {
    const db = new MatrixDatabase(':memory:');
    applyMigrations(db);
    try {
      const swarmRepo = new SwarmRepository(db);
      const eventBus = new DaemonEventBus();
      const seen = new Map<string, string | null | undefined>();
      const orch = new SwarmOrchestrator({
        projectId: 'p1',
        workspaceDir: os.tmpdir(),
        defaultProvider: 'openrouter',
        defaultModelId: 'deepseek/deepseek-chat',
        defaultApiKeyId: 'key-or-default',
        swarmRepo,
        eventBus,
        resolveAdapter: async (_p, activeApiKeyId) => ({
          apiKeyId: activeApiKeyId ?? null,
          adapter: {
            provider: 'openrouter',
            async *chatStream(req: any) {
              const userText = String(req.messages?.find((m: any) => m.role === 'user')?.content ?? '');
              if (userText.includes('w-override')) seen.set('w-override', activeApiKeyId);
              if (userText.includes('w-default')) seen.set('w-default', activeApiKeyId);
              yield { type: 'text', text: 'done' };
            },
          } as any,
        }),
      });
      const sw = await orch.spawnSwarm({
        projectId: 'p1',
        title: 'key test',
        defaultProvider: 'openrouter',
        defaultModelId: 'deepseek/deepseek-chat',
        defaultApiKeyId: 'key-or-paid',
        workers: [
          { name: 'w-default', role: 'coder', taskPrompt: 'task w-default' },
          { name: 'w-override', role: 'coder', taskPrompt: 'task w-override', apiKeyId: 'key-or-worker' },
        ],
      });
      for (let i = 0; i < 60 && orch.getSwarm(sw.session.id)?.session.status !== 'COMPLETED'; i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(seen.get('w-default'), 'key-or-paid');
      assert.equal(seen.get('w-override'), 'key-or-worker');
      orch.dispose();
    } finally {
      db.close();
    }
  });

  it('QuickChatStore persists activeApiKeyId and Strict Coordinator respects apiKeyId', () => {
    const rawDb = new DatabaseSync(':memory:');
    try {
      const store = new QuickChatStore(rawDb);
      const created = store.create({ title: 'QC', provider: 'openrouter', modelId: 'deepseek/deepseek-chat', apiKeyId: 'key-or-paid' });
      assert.equal(created.activeApiKeyId, 'key-or-paid');
      const reloaded = store.get(created.id);
      assert.equal(reloaded?.activeApiKeyId, 'key-or-paid');
      const updated = store.update({ conversationId: created.id, apiKeyId: 'key-or-free' });
      assert.equal(updated.activeApiKeyId, 'key-or-free');

      const qcCfg = resolveCoordinatorTurnConfig({
        input: { mode: 'quick_chat', conversationId: created.id, prompt: 'hi' },
        target: { scopeKey: `quick_chat:${created.id}`, turnStore: {} as any, ws: null, title: 'QC', role: 'planner', provider: 'openrouter', modelId: 'deepseek/deepseek-chat', isTemporary: false },
        settings: undefined,
        quickChatActiveApiKeyId: updated.activeApiKeyId,
        fallbackThinkingLevel: 'auto',
      });
      assert.equal(qcCfg.activeApiKeyId, 'key-or-free');
      assert.equal(qcCfg.workerDefaultApiKeyId, 'key-or-free');

      const sameProvCoord = resolveCoordinatorTurnConfig({
        input: { mode: 'project', nodeId: 'n1', prompt: 'hi', orchestrate: true },
        target: { scopeKey: 'project:w:n1', turnStore: {} as any, ws: null, node: { id: 'n1', activeApiKeyId: 'key-or-paid' } as any, title: 'N', role: 'coder', provider: 'openrouter', modelId: 'deepseek/deepseek-chat', isTemporary: false },
        settings: { orchestration: { orchestrator: { provider: 'openrouter', modelId: 'openai/gpt-5', thinkingLevel: 'auto' } } },
        fallbackThinkingLevel: 'auto',
      });
      assert.equal(sameProvCoord.isStrictCoordinator, true);
      assert.equal(sameProvCoord.activeApiKeyId, 'key-or-paid');
      assert.equal(sameProvCoord.workerDefaultApiKeyId, 'key-or-paid');

      const keyDiffCoord = resolveCoordinatorTurnConfig({
        input: { mode: 'project', nodeId: 'n1', prompt: 'hi', orchestrate: true },
        target: { scopeKey: 'project:w:n1', turnStore: {} as any, ws: null, node: { id: 'n1', activeApiKeyId: 'key-or-free' } as any, title: 'N', role: 'coder', provider: 'openrouter', modelId: 'deepseek/deepseek-chat', isTemporary: false },
        settings: { orchestration: { orchestrator: { provider: 'openrouter', modelId: 'deepseek/deepseek-chat', apiKeyId: 'key-or-paid', thinkingLevel: 'auto' } } },
        fallbackThinkingLevel: 'auto',
      });
      assert.equal(keyDiffCoord.isStrictCoordinator, true);
      assert.equal(keyDiffCoord.activeApiKeyId, 'key-or-paid');
      assert.equal(keyDiffCoord.workerDefaultApiKeyId, 'key-or-free');
    } finally {
      rawDb.close();
    }
  });

  it('resolveRunnerAdapter prefers visible discovered model key when activeApiKeyId is null', async () => {
    const keys = [
      { id: 'key-or-free', provider: 'openrouter', status: 'ACTIVE', encryptedKey: 'enc-free', keyHint: 'free', isFreeTier: true },
      { id: 'key-or-paid', provider: 'openrouter', status: 'ACTIVE', encryptedKey: 'enc-paid', keyHint: 'paid', isFreeTier: false },
    ];
    const discovered = [
      { apiKeyId: 'key-or-free', provider: 'openrouter', modelId: 'deepseek/deepseek-v4.1-flash-1214', isVisible: false },
      { apiKeyId: 'key-or-paid', provider: 'openrouter', modelId: 'deepseek/deepseek-v4.1-flash-1214', isVisible: true },
    ];
    const keysRepo = {
      listKeys: () => keys,
      getKeyById: (id: string) => keys.find((k) => k.id === id) ?? null,
      listDiscoveredModels: ({ provider }: { provider?: string }) => discovered.filter((d) => !provider || d.provider === provider),
    };
    const enclave = {
      withEphemeralSecret: async (enc: string, fn: (b: Buffer) => unknown) => fn(Buffer.from(`sk-${enc}`)),
    };
    const res = await resolveRunnerAdapter({
      provider: 'openrouter',
      modelId: 'deepseek/deepseek-v4.1-flash-1214',
      activeApiKeyId: null,
      keysRepo: keysRepo as any,
      enclave: enclave as any,
    });
    assert.equal(res.apiKeyId, 'key-or-paid');
    assert.equal(res.isFreeTier, false);
  });

  it('ProjectGraphService.createConversationNode persists apiKeyId into activeApiKeyId', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'matrix-node-key-'));
    try {
      const svc = new ProjectGraphService(tmp, false);
      const saved: any[] = [];
      const dagRepo = { createNode: (n: any) => saved.push(n) };
      const { node } = svc.createConversationNode(dagRepo as any, 'proj-1', {
        title: 'Paid Node',
        provider: 'openrouter',
        modelId: 'deepseek/deepseek-v4.1-flash-1214',
        apiKeyId: 'key-or-paid',
      });
      assert.equal(node.activeApiKeyId, 'key-or-paid');
      assert.equal(saved[0]?.activeApiKeyId, 'key-or-paid');
    } finally {
      try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });
});
