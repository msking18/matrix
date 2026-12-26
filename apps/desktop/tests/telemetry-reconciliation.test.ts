/**
 * @fileoverview Regression tests for Gemini modelVersion alias capture, Groq API log
 * reconciliation, per-key Free Tier toggle, proxy wire parity, and FinOps breakdowns.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { GeminiAdapter } from '../../../packages/llm-gateway/src/index.ts';
import { formatOpenAIChatResponse } from '../../../packages/llm-gateway/src/local-proxy/proxy-mappers.ts';
import type { ApiKeyRecord, UsageLedgerRecord } from '../../../packages/shared-types/src/index.ts';
import { VaultEnclave } from '../../../packages/security-vault/src/index.ts';
import { buildFinOpsDashboardViewModel } from '../src/features/dashboard/finops-dashboard.vm.ts';
import { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';
import { AgentTurnRunner } from '../src/server/turns/agent-turn-runner.ts';
import { revertConversationToTurn } from '../src/server/turns/turn-revert-service.ts';
import type { TurnStreamEvent } from '../src/ipc/harness-contracts.ts';

const sse = (frames: unknown[]) => new Response(
  `${frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('')}data: [DONE]\n\n`,
  { status: 200, headers: { 'content-type': 'text/event-stream' } },
);

async function runAndCollect(runner: AgentTurnRunner, convId: string, prompt: string, provider: 'gemini' | 'groq', modelId: string) {
  const started = await runner.startTurn({ mode: 'quick_chat', conversationId: convId, prompt, provider, modelId });
  const events: TurnStreamEvent[] = [];
  await new Promise<void>((resolve) => {
    runner.subscribe(started.runId!, (e) => {
      events.push(e);
      if (e.eventType === 'turn_completed' || e.eventType === 'turn_error' || e.eventType === 'turn_aborted') resolve();
    });
  });
  return { started, events };
}

describe('Telemetry Reconciliation, Gemini Alias & Free Tier Key', () => {
  it('captures Gemini modelVersion alias (3.5->3.6), guards models/ prefix, and splits cached prompt tokens', async () => {
    const adapter = new GeminiAdapter({
      resolveSecret: async () => 'gem-key',
      fetchFn: async (_url, init) => {
        const isAlias = String(_url).includes('gemini-3.5-flash');
        return new Response(JSON.stringify({
          modelVersion: isAlias ? 'gemini-3.6-flash' : 'gemini-2.5-pro',
          candidates: [{ content: { parts: [{ text: 'ok' }] } }],
          usageMetadata: { promptTokenCount: 1200, cachedContentTokenCount: 900, candidatesTokenCount: 85, thoughtsTokenCount: 310, totalTokenCount: 1595 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    const aliased = await adapter.chat({ modelId: 'gemini-3.5-flash', role: 'planner', messages: [{ role: 'user', content: 'hi' }] }, 'k');
    assert.equal(aliased.usage.resolvedModelId, 'gemini-3.6-flash');
    assert.equal(aliased.usage.wasProviderSwapped, true);
    assert.equal(aliased.usage.inputTokens, 300);
    assert.equal(aliased.usage.cachedReadTokens, 900);
    assert.equal(aliased.usage.outputTokens, 85);
    assert.equal(aliased.usage.reasoningTokens, 310);
    assert.equal(aliased.usage.totalTokens, 1595);

    const prefixed = await adapter.chat({ modelId: 'models/gemini-2.5-pro', role: 'planner', messages: [{ role: 'user', content: 'hi' }] }, 'k');
    assert.equal(prefixed.usage.wasProviderSwapped, false);
  });

  it('replays Groq CSV exact tokens/costs, enforces Free Tier ($0), and preserves partial 429 usage across revert/delete', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'matrix-tel-'));
    const reg = new GlobalRegistryService({ globalDbPath: join(dir, 'global.db'), masterPassphrase: 'tel-secret' });
    try {
      const insertKey = (id: string, isFreeTier: boolean) => reg.vault.keysRepo.upsertKey({
        id, provider: 'groq', label: isFreeTier ? 'groq-free' : 'groq-paid',
        encryptedKey: reg.vault.enclave.encryptSecret('gsk_live_test_1234'), keyHint: '...1234',
        alertThresholdPct: 0.8, hardStopOnLimit: true, isFreeTier, status: 'ACTIVE', createdAt: new Date().toISOString(),
      });
      insertKey('key-groq-paid', false);

      let mode: 'paid_hi' | 'free_hi' | 'tool_429' | 'gem_alias' = 'paid_hi';
      let step = 0;
      const runner = new AgentTurnRunner({
        globalRegistry: reg,
        getActiveWorkspace: () => null,
        fetchFn: async () => {
          if (mode === 'gem_alias') {
            return sse([{ modelVersion: 'gemini-3.6-flash', candidates: [{ content: { parts: [{ text: 'Hello' }] } }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 } }]);
          }
          if (mode === 'tool_429') {
            step++;
            if (step === 1) {
              return sse([
                { id: 'req_step1', model: 'openai/gpt-oss-120b', choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'list_capabilities', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] },
                { id: 'req_step1', model: 'openai/gpt-oss-120b', choices: [], usage: { prompt_tokens: 980, completion_tokens: 33, total_tokens: 1013 } },
              ]);
            }
            return new Response(JSON.stringify({ error: { message: 'TPM limit reached' } }), { status: 429 });
          }
          return sse([
            { id: 'req_01m86hzwtye2rsbt2ajyvpc08s', model: 'openai/gpt-oss-120b', choices: [{ delta: { content: 'Hello!' }, finish_reason: 'stop' }] },
            { id: 'req_01m86hzwtye2rsbt2ajyvpc08s', model: 'openai/gpt-oss-120b', choices: [], usage: { prompt_tokens: 948, completion_tokens: 36, total_tokens: 984, completion_tokens_details: { reasoning_tokens: 18 } } },
          ]);
        },
      });

      const conv = reg.quickChats.create({ title: 'groq free', provider: 'groq', modelId: 'openai/gpt-oss-120b' });
      const paid = await runAndCollect(runner, conv.id, 'hi', 'groq', 'openai/gpt-oss-120b');
      const paidDone = paid.events.at(-1)!.payload;
      assert.equal(paidDone.totalTokens, 984);
      assert.equal(paidDone.inputTokens, 948);
      assert.equal(paidDone.outputTokens, 36);
      assert.equal(paidDone.inputCostUsd, 0.0001422);
      assert.equal(paidDone.outputCostUsd, 0.0000216);
      assert.equal(paidDone.costUsd, 0.0001638);

      insertKey('key-groq-paid', true);
      mode = 'free_hi';
      const free = await runAndCollect(runner, conv.id, 'hi again', 'groq', 'openai/gpt-oss-120b');
      const freeDone = free.events.at(-1)!.payload;
      assert.equal(freeDone.totalTokens, 984);
      assert.equal(freeDone.costUsd, 0);
      assert.equal(freeDone.inputCostUsd, 0);
      assert.equal(freeDone.outputCostUsd, 0);

      mode = 'tool_429';
      const failed = await runAndCollect(runner, conv.id, 'run tools', 'groq', 'openai/gpt-oss-120b');
      assert.equal(failed.events.at(-1)!.eventType, 'turn_error');
      assert.equal(failed.events.at(-1)!.payload.totalTokens, 1013);
      assert.equal(reg.quickChats.getUsageTotals().tokens, 984 + 984 + 1013);

      await revertConversationToTurn({ quickChatStore: reg.quickChats, turnRunner: runner }, { mode: 'quick_chat', conversationId: conv.id, targetTurnId: failed.started.userTurnId! });
      reg.quickChats.delete(conv.id);
      const ledgerAfterDelete = reg.quickChats.listUsage();
      assert.equal(reg.quickChats.getUsageTotals().tokens, 2981);
      assert.equal(ledgerAfterDelete.some((r) => r.wasDeadEnd && r.totalTokens === 1013), true);

      reg.vault.keysRepo.upsertKey({
        id: 'key-gem', provider: 'gemini', label: 'gem-free', encryptedKey: reg.vault.enclave.encryptSecret('AIza_test_key'),
        keyHint: '...key', alertThresholdPct: 0.8, hardStopOnLimit: true, isFreeTier: true, status: 'ACTIVE', createdAt: new Date().toISOString(),
      });
      const gemConv = reg.quickChats.create({ title: 'gemini free', provider: 'gemini', modelId: 'gemini-3.5-flash' });
      mode = 'gem_alias';
      const gemRun = await runAndCollect(runner, gemConv.id, 'hi', 'gemini', 'gemini-3.5-flash');
      assert.equal(gemRun.events.some((e) => e.eventType === 'status' && e.payload.state === 'MODEL_ALIAS_RESOLVED' && e.payload.resolvedModelId === 'gemini-3.6-flash'), true);
      assert.equal(reg.quickChats.listUsage().at(-1)?.modelId, 'gemini-3.6-flash');
    } finally {
      reg.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reconstructs inclusive proxy wire usage and builds FinOps provider/model/project/quick chat breakdowns', () => {
    const proxyRes = formatOpenAIChatResponse({
      content: 'ok', toolCalls: [],
      usage: { requestedModelId: 'gpt-4.1', resolvedModelId: 'gpt-4.1', inputTokens: 700, cachedReadTokens: 300, cachedWriteTokens: 0, outputTokens: 80, reasoningTokens: 20, totalTokens: 1100, exactCostUsd: 0, latencyMs: 10, timeToFirstTokenMs: 5, wasProviderSwapped: false },
    });
    assert.deepEqual(proxyRes.usage, { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 });

    const enclave = new VaultEnclave('vm-breakdown');
    const keyRec: ApiKeyRecord = {
      id: 'k-groq', provider: 'groq', label: 'Groq Free', encryptedKey: enclave.encryptSecret('gsk_1234'), keyHint: '...1234',
      alertThresholdPct: 0.8, hardStopOnLimit: true, isFreeTier: true, status: 'ACTIVE', createdAt: '2026-11-24T00:00:00Z',
    };
    const projRow: UsageLedgerRecord = {
      id: 'p1', timestamp: '2026-11-24T10:00:00Z', dateDay: '2026-11-24', dateMonth: '2026-11',
      projectId: 'proj-1', conversationNodeId: 'n1', apiKeyId: 'k-groq', provider: 'groq',
      requestedModelId: 'openai/gpt-oss-120b', modelId: 'openai/gpt-oss-120b', wasModelSwapped: false, role: 'coder',
      inputTokens: 400, outputTokens: 50, cachedReadTokens: 100, cachedWriteTokens: 0, reasoningTokens: 25, totalTokens: 575,
      inputCostUsd: 0.001, outputCostUsd: 0.002, costUsd: 0.003, latencyMs: 100, wasDeadEnd: false,
    };
    const finops = buildFinOpsDashboardViewModel({
      keys: [keyRec], usageRows: [projRow], provenanceSpans: [], dateDay: '2026-11-24', dateMonth: '2026-11', timeframe: 'today',
      nowIso: '2026-11-24T12:00:00Z',
      projectUsageGroups: [{ projectId: 'proj-1', projectName: 'Matrix', workspaceDir: '/ws/matrix', usageRows: [projRow] }],
      quickChatUsageRows: [{
        id: 'iu1', turnId: 't1', conversationId: 'imp-1', conversationTitle: 'groq free', timestamp: '2026-11-24T10:35:00Z',
        dateDay: '2026-11-24', dateMonth: '2026-11', apiKeyId: 'k-groq', provider: 'groq', requestedModelId: 'openai/gpt-oss-20b',
        modelId: 'openai/gpt-oss-20b', inputTokens: 980, outputTokens: 16, cachedReadTokens: 0, cachedWriteTokens: 0,
        reasoningTokens: 16, totalTokens: 1012, inputCostUsd: 0, outputCostUsd: 0, costUsd: 0, latencyMs: 50, status: 'COMPLETED', wasDeadEnd: false,
      }],
    });
    assert.equal(finops.providerBreakdown?.[0]?.totalTokens, 1587);
    assert.equal(finops.modelBreakdown?.length, 2);
    assert.equal(finops.projectBreakdown?.[0]?.projectName, 'Matrix');
    assert.equal(finops.quickChatBreakdown?.[0]?.conversationTitle, 'groq free');
    assert.equal(finops.keyCards[0]?.dailyTokens, 1587);
    assert.equal(finops.keyCards[0]?.dailyInputTokens, 1480);
    assert.equal(finops.keyCards[0]?.dailyOutputTokens, 107);
    assert.equal(finops.totals.quickChatTokens, 1012);
    assert.equal(finops.totals.quickChatSpendUsd, 0);
  });
});
