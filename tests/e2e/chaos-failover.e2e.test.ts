/**
 * @fileoverview End-to-end chaos & failover tests (F-15, Task 6.1): quota circuit-breaker +
 * 429 OpenRouter reconciliation, 3-strike dead-end + 120K->16K hot-swap, and VRAM admission.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { MatrixDatabase, applyMigrations, ApiKeysRepository, UsageLedgerRepository } from '../../packages/storage/src/index.ts';
import { VaultEnclave, extractKeyHint } from '../../packages/security-vault/src/index.ts';
import { MeteringCoordinator, evaluateKeyQuota } from '../../packages/metering/src/index.ts';
import { AnthropicAdapter, GeminiAdapter, OpenRouterAdapter, SmartRouter, type FetchLike } from '../../packages/llm-gateway/src/index.ts';
import { AgMemorySqliteReader, initAgMemorySchema, compileCognitiveHandoff, formatHandoffMarkdown, compactMessagesForTargetWindow } from '../../packages/memory-bridge/src/index.ts';
import { parseNvidiaSmiCsv, parseOllamaPsResponse, detectCpuOffloadSpill, estimateModelVramMb, WorkloadAdmissionController } from '../../packages/hardware-guard/src/index.ts';
import { MatrixTurnOrchestrator, type MemoryBridgePort, type TurnGatewayPort } from '../../packages/matrix-core/src/index.ts';
import type { ChatMessage, HardwareSnapshot, ProviderId } from '../../packages/shared-types/src/index.ts';

const jsonRes = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('Scenario 1: quota circuit-breaker + 429 failover -> OpenRouter reconciliation -> matrix.db', async () => {
  const db = new MatrixDatabase(':memory:');
  applyMigrations(db);
  const keysRepo = new ApiKeysRepository(db);
  const usageRepo = new UsageLedgerRepository(db);
  const enclave = new VaultEnclave('chaos-e2e-master-secret');
  const metering = new MeteringCoordinator();
  const ts = '2026-11-18T12:00:00.000Z';

  const seedKey = (id: string, provider: ProviderId, secret: string, dailyBudgetUsd: number): void => {
    keysRepo.upsertKey({
      id, provider, label: `${provider}-key`, encryptedKey: enclave.encryptSecret(secret),
      keyHint: extractKeyHint(secret), dailyBudgetUsd, alertThresholdPct: 0.8,
      hardStopOnLimit: true, status: 'ACTIVE', createdAt: ts,
    });
  };
  seedKey('k-ant', 'anthropic', 'sk-ant-secret-1111', 5.0);
  seedKey('k-gem', 'gemini', 'AIza-gem-secret-2222', 20.0);
  seedKey('k-or', 'openrouter', 'sk-or-secret-3333', 50.0);

  usageRepo.recordUsage(metering.buildUsageLedgerRecord({
    id: 'u-prior', timestamp: ts, projectId: 'proj-chaos',
    conversationNodeId: 'node-0', apiKeyId: 'k-ant', provider: 'anthropic', role: 'coder',
    usage: { requestedModelId: 'claude-sonnet-4', resolvedModelId: 'claude-sonnet-4', inputTokens: 100, outputTokens: 50, cachedReadTokens: 0, cachedWriteTokens: 0, reasoningTokens: 0, totalTokens: 150, exactCostUsd: 5.0, latencyMs: 50, timeToFirstTokenMs: 10, wasProviderSwapped: false },
  }));

  const resolveSecret = async (keyId: string): Promise<string> =>
    enclave.withEphemeralSecret(keysRepo.getKeyById(keyId)!.encryptedKey, (buf) => buf.toString('utf8'));

  let antCalls = 0;
  const mockFetch: FetchLike = async (input) => {
    const url = String(input);
    if (url.includes('anthropic.com')) { antCalls += 1; return jsonRes({ error: 'blocked' }, 500); }
    if (url.includes('generativelanguage.googleapis.com')) return jsonRes({ error: { message: 'rate limit' } }, 429);
    if (url.endsWith('/chat/completions')) {
      return jsonRes({ id: 'gen-e2e-1', model: 'gemini-2.5-pro', choices: [{ message: { content: 'Fixed via Vertex' } }], usage: { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500 } });
    }
    if (url.includes('/generation?id=gen-e2e-1')) {
      return jsonRes({ data: { id: 'gen-e2e-1', model: 'gemini-2.5-pro', provider_name: 'Google Vertex', total_cost: 0.0042, native_tokens_prompt: 1200, native_tokens_completion: 300, native_tokens_cached: 200, native_tokens_reasoning: 100 } });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const router = new SmartRouter({
    adapters: {
      anthropic: new AnthropicAdapter({ resolveSecret, fetchFn: mockFetch }),
      gemini: new GeminiAdapter({ resolveSecret, fetchFn: mockFetch }),
      openrouter: new OpenRouterAdapter({ resolveSecret, fetchFn: mockFetch }),
    },
    roleRoutes: {
      coder: [
        { provider: 'anthropic', modelId: 'claude-sonnet-4', apiKeyId: 'k-ant' },
        { provider: 'gemini', modelId: 'gemini-2.5-pro', apiKeyId: 'k-gem' },
        { provider: 'openrouter', modelId: 'openrouter/auto', apiKeyId: 'k-or' },
      ],
    },
    quotaChecker: (apiKeyId) => {
      const t = usageRepo.getKeyPeriodTotals(apiKeyId, ts.slice(0, 10), ts.slice(0, 7));
      return evaluateKeyQuota(keysRepo.getKeyById(apiKeyId)!, { ...t, rolling7DayDailyAvgUsd: t.dailySpendUsd });
    },
  });

  const res = await router.routeChat({ role: 'coder', messages: [{ role: 'user', content: 'Fix build' }] });
  assert.equal(antCalls, 0);
  assert.equal(res.failoverEvents.length, 2);
  assert.match(res.failoverEvents[0].reason, /QUOTA_EXHAUSTED/);
  assert.equal(res.failoverEvents[1].statusCode, 429);
  assert.equal(res.routeTaken.provider, 'openrouter');

  const ledger = metering.buildUsageLedgerRecord({
    id: 'u-or-1', timestamp: ts, projectId: 'proj-chaos',
    conversationNodeId: 'node-1', apiKeyId: 'k-or', provider: 'openrouter', role: 'coder', usage: res.response.usage,
  });
  usageRepo.recordUsage(ledger);
  assert.equal(ledger.wasModelSwapped, true);
  assert.equal(ledger.modelId, 'gemini-2.5-pro');
  assert.equal(ledger.upstreamProvider, 'Google Vertex');
  assert.equal(ledger.providerGenerationId, 'gen-e2e-1');
  const totals = usageRepo.getKeyPeriodTotals('k-or', ts.slice(0, 10), ts.slice(0, 7));
  assert.equal(totals.dailySpendUsd, 0.0042);
  assert.equal(totals.dailyTokens, 1500);
  enclave.destroy();
  db.close();
});

test('Scenario 2: 3-strike dead-end -> .ag-memory-mcp SQLite -> hot-swap & 120K->16K compaction', async () => {
  const agDb = new DatabaseSync(':memory:');
  initAgMemorySchema(agDb);
  const reader = new AgMemorySqliteReader(agDb);

  const memoryBridge: MemoryBridgePort = {
    checkDeadEnds: async (err) => reader.checkDeadEnds(err).map((d) => `${d.id}: ${d.errorPattern}`),
    recordDeadEnd: async (entry) => {
      agDb.prepare('INSERT INTO dead_ends (id, error_pattern, attempted_solution, root_cause, files_json, kind, constraints_json, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('de-1', entry.errorPattern, entry.attemptedSolution, entry.rootCause, JSON.stringify(entry.files), 'error_loop', '["Never ignore TS2322 in router.ts"]', 'ACTIVE', '2026-11-18T12:00:00Z');
    },
    compileHandoff: async (p) => formatHandoffMarkdown(compileCognitiveHandoff({
      activeFeatureGoal: 'Resolve router.ts compile error', previousModelId: p.previousModelId,
      nextModelId: p.nextModelId, handoffReason: p.reason, architectureNodes: reader.getHydratedStatus('D:/Media/Projects/Gemini/Matrix').architectureNodes,
      dirtyFiles: ['src/router.ts'], fileMemories: [], deadEnds: reader.checkDeadEnds('TS2322'), nextMicroTask: p.nextMicroTask,
    })),
  };

  let failCount = 0;
  const gateway: TurnGatewayPort = {
    executeTurn: async (target) => {
      if (target.provider === 'anthropic') { failCount += 1; throw new Error('TS2322 type mismatch in router.ts'); }
      return { content: `Patched via ${target.modelId}`, toolCalls: [], usage: { requestedModelId: target.modelId, resolvedModelId: target.modelId, inputTokens: 400, outputTokens: 80, cachedReadTokens: 0, cachedWriteTokens: 0, reasoningTokens: 0, totalTokens: 480, exactCostUsd: 0, latencyMs: 25, timeToFirstTokenMs: 5, wasProviderSwapped: false } };
    },
  };

  const orch = new MatrixTurnOrchestrator({ initialTarget: { provider: 'anthropic', modelId: 'claude-sonnet-4', apiKeyId: 'k-ant' }, gateway, memoryBridge });
  const turnInput = { turnIndex: 2, stepId: 'step-build', role: 'coder' as const, userMessage: 'Fix TS2322', confidencePct: 98, targetFiles: ['src/router.ts'] };
  assert.equal((await orch.runTurn(turnInput)).status, 'RETRY_WITH_MEMORY_CHECK');
  assert.equal((await orch.runTurn(turnInput)).status, 'RETRY_WITH_MEMORY_CHECK');
  assert.equal((await orch.runTurn(turnInput)).status, 'HALTED_DEAD_END');
  assert.equal(failCount, 3);
  assert.equal(reader.checkDeadEnds('TS2322').length, 1);

  const handoffMd = await orch.hotSwapModel({ nextTarget: { provider: 'ollama', modelId: 'qwen2.5-coder:14b', apiKeyId: null }, reason: '3-strike dead-end', nextMicroTask: 'Use strict adapter typing' });
  assert.match(handoffMd, /<MATRIX_COGNITIVE_HANDOFF>/);
  assert.match(handoffMd, /TS2322/);

  const bloatedTranscript: ChatMessage[] = [
    { role: 'system', content: 'You are Matrix coder.' },
    ...Array.from({ length: 12 }, (_, i) => ({ role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant', content: `Turn ${i}: ` + 'x'.repeat(10000) })),
    { role: 'user', content: 'Apply minimal fix to src/router.ts' },
  ];
  const packet = compileCognitiveHandoff({
    activeFeatureGoal: 'Resolve router.ts compile error', previousModelId: 'claude-sonnet-4',
    nextModelId: 'qwen2.5-coder:14b', handoffReason: '3-strike dead-end', architectureNodes: [],
    dirtyFiles: ['src/router.ts'], fileMemories: [], deadEnds: reader.checkDeadEnds('TS2322'), nextMicroTask: 'Use strict adapter typing',
  });
  const compacted = compactMessagesForTargetWindow(bloatedTranscript, 16000, packet);
  assert.equal(compacted.wasCompacted, true);
  assert.ok(compacted.estimatedTokensBefore > 25000);
  assert.ok(compacted.estimatedTokensAfter <= 12000);
  const joined = compacted.messages.map((m) => m.content).join('\n');
  assert.match(joined, /<MATRIX_COGNITIVE_HANDOFF>/);
  assert.match(joined, /TS2322/);
  assert.equal((await orch.runTurn({ ...turnInput, stepId: 'step-build-v2', history: compacted.messages.filter((m) => m.role !== 'system') })).status, 'SUCCESS');
  agDb.close();
});

test('Scenario 3: GPU VRAM saturation (>85%) & Ollama CPU-offload spill admission control', () => {
  const gpus = parseNvidiaSmiCsv('0, RTX 4080, 92, 14500, 16384, 79');
  assert.equal(gpus.length, 1);
  assert.ok(gpus[0].vramUsedMb / gpus[0].vramTotalMb > 0.85);

  const mb = 1024 * 1024;
  const localModels = parseOllamaPsResponse({
    models: [
      { name: 'qwen2.5-coder:14b', size: 10000 * mb, size_vram: 5500 * mb },
      { name: 'nomic-embed-text:latest', size: 9000 * mb, size_vram: 9000 * mb },
    ],
  });
  assert.equal(localModels[0].gpuResidencyRatio, 0.55);

  const spills = detectCpuOffloadSpill(localModels);
  assert.equal(spills.length, 1);
  assert.equal(spills[0].modelId, 'qwen2.5-coder:14b');
  assert.equal(spills[0].severity, 'warning');

  const est32bQ4 = estimateModelVramMb({ parameterBillions: 32, quantization: 'q4_k_m', contextTokens: 16384 });
  assert.ok(est32bQ4 > 16384);

  const snapshot: HardwareSnapshot = { sampledAt: '2026-11-18T12:00:00Z', cpuUtilizationPct: 45, ramTotalMb: 65536, ramUsedMb: 28000, swapUtilizationPct: 0, gpus };
  const controller = new WorkloadAdmissionController();
  const unloadDecision = controller.evaluateAdmission({ isLocal: true, modelId: 'qwen2.5-coder:14b', overflowPolicy: 'auto-unload-idle', overflowTargetModelId: 'gemini-2.5-pro' }, snapshot, localModels);
  assert.equal(unloadDecision.action, 'UNLOAD_IDLE_AND_DISPATCH');
  assert.deepEqual(unloadDecision.modelsToUnload, ['nomic-embed-text:latest']);
  const overflowDecision = controller.evaluateAdmission({ isLocal: true, modelId: 'qwen2.5-coder:32b', estimatedVramMb: est32bQ4, overflowPolicy: 'overflow-cloud', overflowTargetModelId: 'gemini-2.5-pro' }, snapshot, localModels);
  assert.equal(overflowDecision.action, 'OVERFLOW_CLOUD');
  assert.equal(overflowDecision.overflowTargetModelId, 'gemini-2.5-pro');
});
