/**
 * @fileoverview E2E integration tests covering Wave 1-3 fixes (Items 2, 4, 5, 7, 11).
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DagRepository, TurnsRepository } from '../../packages/storage/src/index.ts';
import { listAllProjectMemories } from '../../packages/memory-bridge/src/index.ts';
import { bootstrapWorkspaceControlPlane } from '../../apps/desktop/src/index.ts';
import { executeAgentTool } from '../../apps/desktop/src/server/turns/tools/agent-tools-executor.ts';
import { revertConversationToTurn } from '../../apps/desktop/src/server/turns/turn-revert-service.ts';
import { resolveSubAgentModel, runSubAgentDelegation } from '../../apps/desktop/src/server/subagents/subagent-runner.ts';

describe('Wave 11-Points E2E Integration (Items 2, 4, 5, 7, 11)', () => {
  let rootDir = '';
  let wsDir = '';
  let agDir = '';
  let globalDbPath = '';
  let prevAgEnv: string | undefined;

  beforeEach(() => {
    prevAgEnv = process.env.AG_MEMORY_DATA_DIR;
    rootDir = mkdtempSync(join(tmpdir(), 'matrix-e2e-'));
    wsDir = join(rootDir, 'workspace');
    agDir = join(rootDir, 'ag-memory');
    globalDbPath = join(rootDir, 'global.db');
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(agDir, { recursive: true });
    process.env.AG_MEMORY_DATA_DIR = agDir;
  });

  afterEach(() => {
    if (prevAgEnv === undefined) delete process.env.AG_MEMORY_DATA_DIR;
    else process.env.AG_MEMORY_DATA_DIR = prevAgEnv;
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('Items 4 & 5: initializes project memory and emits single DESIGN root without FeatureEpicNode', async () => {
    const plane = await bootstrapWorkspaceControlPlane({ workspaceDir: wsDir, globalDbPath, agMemoryDataDir: agDir, seedDemo: false });
    try {
      const mem = listAllProjectMemories(wsDir, { dataRoot: agDir });
      assert.equal(mem.initialized, true);
      assert.deepEqual(mem.nodes.filter((n) => n.category === 'architecture').map((n) => n.slug).sort(), ['build-run', 'project-structure', 'tech-stack']);

      const created = await plane.router.handle('conversation:createNode', { title: 'Auth Conversation', phase: 'DESIGN' });
      const graph = await plane.router.handle('dag:getWorkspaceGraph', {});
      assert.equal(graph.nodes.some((n) => n.type === 'FeatureEpicNode'), false);
      assert.equal(graph.nodes.filter((n) => n.id === created.node.id).length, 1);

      const { conversation } = await plane.router.handle('quickChat:create', { title: 'Scratchpad' });
      const promoDir = join(rootDir, 'promoted-parent');
      const promo = await plane.router.handle('quickChat:promoteToProject', {
        conversationId: conversation.id, mode: 'NEW', path: promoDir, name: 'promoted-app', nodeTitle: 'Promoted',
      });
      const promoGraph = await plane.router.handle('dag:getWorkspaceGraph', {});
      assert.equal(promoGraph.nodes.some((n) => n.type === 'FeatureEpicNode'), false);
      assert.equal(promoGraph.nodes.some((n) => n.id === promo.nodeId), true);
      assert.equal(listAllProjectMemories(join(promoDir, 'promoted-app'), { dataRoot: agDir }).initialized, true);
    } finally { plane.close(); }
  });

  it('Item 7: lists >25 discovered models and applies bulk visibility & thinking preferences', async () => {
    const plane = await bootstrapWorkspaceControlPlane({ workspaceDir: wsDir, globalDbPath, agMemoryDataDir: agDir, seedDemo: false });
    try {
      const keysRepo = plane.keysRepo;
      const now = new Date().toISOString();
      keysRepo.upsertKey({
        id: 'key-or-1', provider: 'openrouter', label: 'OR Key', encryptedKey: new Uint8Array([1, 2, 3]),
        keyHint: 'sk-...test', alertThresholdPct: 80, status: 'ACTIVE', hardStopOnLimit: false, createdAt: now,
      });
      for (let i = 0; i < 30; i += 1) {
        const isFree = i < 2;
        keysRepo.upsertDiscoveredModel({
          id: `dm-${i}`, apiKeyId: 'key-or-1', provider: 'openrouter',
          modelId: isFree ? `vendor/model-${i}:free` : `vendor/model-${i}`,
          displayName: `Model ${i}`, contextWindow: 128000, supportsTools: true, supportsThinking: true,
          supportsCaching: false, supportsVision: false, inputCostPer1mUsd: isFree ? 0 : 1.5, outputCostPer1mUsd: isFree ? 0 : 3.0,
          cachedReadCostPer1mUsd: 0, isLoadedInVram: false, isVisible: true, defaultThinkingLevel: 'auto', lastDiscoveredAt: now,
        });
      }
      assert.equal((await plane.router.handle('vault:listKeyModels', { apiKeyId: 'key-or-1' })).models.length, 30);
      assert.equal((await plane.router.handle('vault:bulkSetModelVisibility', { apiKeyId: 'key-or-1', mode: 'free' })).updatedCount, 30);
      const availFree = await plane.router.handle('vault:listAvailableModels', undefined);
      assert.deepEqual(availFree.models.filter((m) => m.provider === 'openrouter').map((m) => m.modelId).sort(), ['vendor/model-0:free', 'vendor/model-1:free']);

      await plane.router.handle('vault:bulkSetModelVisibility', { apiKeyId: 'key-or-1', visibleIds: ['dm-0', 'dm-1'] });
      await plane.router.handle('vault:setModelPreferences', { modelRecordId: 'dm-0', isVisible: false });
      await plane.router.handle('vault:setModelPreferences', { modelRecordId: 'dm-1', isVisible: true, defaultThinkingLevel: 'high' });

      const orAfter = (await plane.router.handle('vault:listAvailableModels', undefined)).models.filter((m) => m.provider === 'openrouter');
      assert.equal(orAfter.length, 1);
      assert.equal(orAfter[0]?.modelId, 'vendor/model-1:free');
      assert.equal(orAfter[0]?.defaultThinkingLevel, 'high');
    } finally { plane.close(); }
  });

  it('Item 2: reverts conversation to target turn and restores file snapshots in reverse order', async () => {
    const plane = await bootstrapWorkspaceControlPlane({
      workspaceDir: wsDir, globalDbPath, agMemoryDataDir: agDir, seedDemo: false,
    });
    try {
      const demoFile = join(wsDir, 'src', 'demo.txt');
      mkdirSync(join(wsDir, 'src'), { recursive: true });
      writeFileSync(demoFile, 'v0', 'utf8');

      const { node: rootNode } = await plane.router.handle('conversation:createNode', { title: 'Revert Test', phase: 'DESIGN' });
      const rootNodeId = rootNode.id;
      const turnsRepo = new TurnsRepository(plane.db);
      const t1 = turnsRepo.createTurn({
        id: 'turn-1', projectId: plane.projectId, conversationNodeId: rootNodeId,
        role: 'user', status: 'COMPLETED', provider: 'gemini', modelId: 'gemini-2.5-pro',
        content: 'First edit prompt', checkpointId: 'ckpt-1',
      });
      await executeAgentTool(
        { mode: 'project', workspaceDir: wsDir, projectId: plane.projectId, nodeId: rootNodeId, turnId: t1.id, checkpointId: 'ckpt-1' },
        { id: 'call-1', name: 'edit_file', arguments: { filePath: 'src/demo.txt', content: 'v1' } },
      );
      const t2 = turnsRepo.createTurn({
        id: 'turn-2', projectId: plane.projectId, conversationNodeId: rootNodeId,
        role: 'user', status: 'COMPLETED', provider: 'gemini', modelId: 'gemini-2.5-pro',
        content: 'Second edit prompt', checkpointId: 'ckpt-2',
      });
      await executeAgentTool(
        { mode: 'project', workspaceDir: wsDir, projectId: plane.projectId, nodeId: rootNodeId, turnId: t2.id, checkpointId: 'ckpt-2' },
        { id: 'call-2', name: 'edit_file', arguments: { filePath: 'src/demo.txt', content: 'v2' } },
      );
      assert.equal(readFileSync(demoFile, 'utf8'), 'v2');

      const res = await revertConversationToTurn({
        db: plane.db, workspaceDir: wsDir, dagRepo: new DagRepository(plane.db),
        quickChatStore: { getTurnById: () => undefined, deleteTurnsFromIndex: () => 0 } as never,
        turnRunner: { abortAndAwaitScope: async () => false },
      }, { mode: 'project', nodeId: rootNodeId, targetTurnId: 'turn-1' });

      assert.equal(res.revertedTurnCount, 2);
      assert.equal(res.draft.prompt, 'First edit prompt');
      assert.equal(readFileSync(demoFile, 'utf8'), 'v0');
      assert.equal(turnsRepo.listNodeTranscript(rootNodeId).length, 0);
    } finally {
      plane.close();
    }
  });

  it('Item 11: persists orchestration settings and enforces sub-agent role routing & depth guard', async () => {
    const plane = await bootstrapWorkspaceControlPlane({
      workspaceDir: wsDir, globalDbPath, agMemoryDataDir: agDir, seedDemo: false,
    });
    try {
      await plane.router.handle('settings:updateGlobal', {
        orchestration: {
          orchestrator: { provider: 'anthropic', modelId: 'claude-sonnet-4' },
          subAgent: { provider: 'gemini', modelId: 'gemini-2.5-flash', thinkingLevel: 'low' },
          maxSubAgentDepth: 1,
        },
      });
      const eff = await plane.router.handle('settings:updateProjectOverrides', {
        orchestration: {
          roleOverrides: { reviewer: { provider: 'openai', modelId: 'gpt-4.1', thinkingLevel: 'high' } },
        },
      });

      const reviewerModel = resolveSubAgentModel(eff.effective, 'reviewer', { provider: 'gemini', modelId: 'fallback' });
      assert.equal(reviewerModel.provider, 'openai');
      assert.equal(reviewerModel.modelId, 'gpt-4.1');

      const coderModel = resolveSubAgentModel(eff.effective, 'coder', { provider: 'gemini', modelId: 'fallback' });
      assert.equal(coderModel.provider, 'gemini');
      assert.equal(coderModel.modelId, 'gemini-2.5-flash');

      const guarded = await runSubAgentDelegation({
        task: 'Nested task', role: 'reviewer', depth: 1,
        parentTarget: { mode: 'project', provider: 'anthropic', modelId: 'claude-sonnet-4' },
        rt: null, settings: eff.effective, signal: new AbortController().signal,
        emitProgress: () => {}, resolveAdapter: async () => ({ apiKeyId: null }), executeTool: async () => ({ output: '' }),
      });
      assert.equal(guarded.ok, false);
      assert.match(String(guarded.error), /Maximum sub-agent delegation depth reached/);
    } finally {
      plane.close();
    }
  });
});
