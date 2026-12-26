/**
 * @fileoverview Unit tests for hybrid Unicode + semantic cold-resume intent classification
 * and gating inside `prepareTurnLedger`.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { LLMProviderAdapter } from '../../../packages/shared-types/src/index.ts';
import type { PersistedTurnView } from '../src/ipc/harness-contracts.ts';
import {
  classifyResumeIntent,
  classifyResumeIntentSemantic,
  tokenize,
} from '../src/server/turns/ledger/intent-router.ts';
import { createEmptyLedger, mergeLedgerUpdate } from '../src/server/turns/ledger/ledger-schema.ts';
import { loadChatLedger, saveChatLedger } from '../src/server/turns/ledger/ledger-store.ts';
import { createColdResumeConfirmer, prepareTurnLedger, rebuildLedgerFromTranscript } from '../src/server/turns/ledger/turn-ledger-bridge.helper.ts';
import { ToolApprovalBroker } from '../src/server/turns/guards/tool-approval-broker.ts';

function makeTurn(turnIndex: number, role: 'user' | 'assistant', content: string): PersistedTurnView {
  return {
    id: `turn-${turnIndex}`,
    turnIndex,
    role,
    status: 'COMPLETED',
    provider: 'anthropic',
    modelId: 'claude-sonnet-4-5',
    content,
    attachments: [],
    skills: [],
    mcpTools: [],
    costUsd: 0,
    totalTokens: 0,
    createdAt: '2026-12-20T00:00:00.000Z',
    events: [],
  };
}

function makeMockAdapter(responseText: string): LLMProviderAdapter {
  return {
    provider: 'gemini',
    async *chatStream() {
      yield { type: 'text', text: responseText };
      yield { type: 'done', finishReason: 'stop' };
    },
  } as unknown as LLMProviderAdapter;
}

describe('hybrid Unicode + semantic intent router', () => {
  it('tokenizes CJK bigrams, Devanagari, and accented Latin scripts', () => {
    const zh = tokenize('修复认证令牌刷新错误');
    assert.ok(zh.has('认证'));
    assert.ok(zh.has('令牌'));
    assert.ok(zh.has('刷新'));

    const hi = tokenize('लॉगिन प्रमाणीकरण त्रुटि ठीक करें');
    assert.ok(hi.has('लॉगिन'));
    assert.ok(hi.has('त्रुटि'));

    const es = tokenize('Arreglar la autenticación del token');
    assert.ok(es.has('autenticación'));
    assert.ok(es.has('token'));

    const match = classifyResumeIntent({
      prompt: '关于认证令牌的问题',
      cacheReason: 'ttl_expired',
      currentTask: '修复认证令牌刷新',
    });
    assert.equal(match, 'continue');
  });

  it('uses LLM semantic classifier for non-English/slang and skips it on swaps', async () => {
    let called = 0;
    const swapRes = await classifyResumeIntentSemantic({
      prompt: '別の話題だけど天気を教えて',
      cacheReason: 'model_swap',
      classifyWithLlm: async () => {
        called += 1;
        return '{"profile":"unrelated"}';
      },
    });
    assert.equal(swapRes.profile, 'continue');
    assert.equal(swapRes.source, 'heuristic');
    assert.equal(called, 0);

    // Non-English meta-intent with fenced JSON response
    const deepRes = await classifyResumeIntentSemantic({
      prompt: '先ほどのエラー出力をそのまま見せてください',
      cacheReason: 'ttl_expired',
      currentTask: 'Refactor auth middleware',
      classifyWithLlm: async () => '```json\n{"profile":"deep"}\n```',
    });
    assert.equal(deepRes.profile, 'deep');
    assert.equal(deepRes.source, 'semantic');

    // Informal English side-quest
    const unrelatedRes = await classifyResumeIntentSemantic({
      prompt: 'nah forget all that, totally random side quest about regexes',
      cacheReason: 'ttl_expired',
      currentTask: 'Fix Electron packaging',
      classifyWithLlm: async () => '{"profile":"unrelated"}',
    });
    assert.equal(unrelatedRes.profile, 'unrelated');
    assert.equal(unrelatedRes.source, 'semantic');
  });

  it('falls back silently to Unicode heuristic on error or timeout', async () => {
    const errRes = await classifyResumeIntentSemantic({
      prompt: 'scroll back to what you said earlier',
      cacheReason: 'ttl_expired',
      classifyWithLlm: async () => { throw new Error('network down'); },
    });
    assert.equal(errRes.profile, 'deep');
    assert.equal(errRes.source, 'heuristic');

    const timeoutRes = await classifyResumeIntentSemantic({
      prompt: 'keep going with the same fix',
      cacheReason: 'ttl_expired',
      timeoutMs: 200,
      classifyWithLlm: async (_msgs, sig) => new Promise<string>((_resolve, reject) => {
        sig.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
    });
    assert.equal(timeoutRes.profile, 'continue');
    assert.equal(timeoutRes.source, 'heuristic');
  });

  it('only calls resolveClassifier on cold long chats inside prepareTurnLedger', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mx-intent-'));
    try {
      const scopeKey = 'project:ws1:node-intent';
      const oldTs = new Date(Date.now() - 60 * 60_000).toISOString();
      const freshTs = new Date(Date.now() - 10_000).toISOString();

      // 1. Warm turn -> skip classifier
      saveChatLedger({ mode: 'project', workspaceDir: dir, scopeKey }, mergeLedgerUpdate(createEmptyLedger(scopeKey), {
        lastExecutedModel: { provider: 'anthropic', modelId: 'claude-sonnet-4-5', apiKeyId: null, isStrictCoordinator: false, completedAt: freshTs },
      }));
      const big = 'x'.repeat(6000);
      const longHist = Array.from({ length: 16 }, (_, i) => makeTurn(i, i % 2 === 0 ? 'user' : 'assistant', `Turn ${i}: ${big}`));
      let calls = 0;
      const resolveClassifier = async () => { calls += 1; return { adapter: makeMockAdapter('{"profile":"adjacent"}'), modelId: 'gemini-2.5-flash', apiKeyId: null }; };

      await prepareTurnLedger({
        mode: 'project', workspaceDir: dir, scopeKey, history: longHist, prompt: 'follow up',
        nextProvider: 'anthropic', nextModelId: 'claude-sonnet-4-5', nextIsStrictCoordinator: false,
        emitStatus: () => {}, resolveClassifier,
      });
      assert.equal(calls, 0);

      // 2. Cold short chat -> skip classifier
      saveChatLedger({ mode: 'project', workspaceDir: dir, scopeKey }, mergeLedgerUpdate(createEmptyLedger(scopeKey), {
        lastExecutedModel: { provider: 'anthropic', modelId: 'claude-sonnet-4-5', apiKeyId: null, isStrictCoordinator: false, completedAt: oldTs },
      }));
      await prepareTurnLedger({
        mode: 'project', workspaceDir: dir, scopeKey, history: [makeTurn(0, 'user', 'hi'), makeTurn(1, 'assistant', 'hello')], prompt: 'follow up',
        nextProvider: 'anthropic', nextModelId: 'claude-sonnet-4-5', nextIsStrictCoordinator: false,
        emitStatus: () => {}, resolveClassifier,
      });
      assert.equal(calls, 0);

      // 3. Cold long chat -> invoke classifier & emit classifierSource
      const statuses: Array<Record<string, unknown>> = [];
      const res = await prepareTurnLedger({
        mode: 'project', workspaceDir: dir, scopeKey, history: longHist, prompt: 'unrelated question in Japanese',
        nextProvider: 'anthropic', nextModelId: 'claude-sonnet-4-5', nextIsStrictCoordinator: false,
        emitStatus: (s) => statuses.push(s), resolveClassifier,
      });
      assert.equal(calls, 1);
      assert.equal(res.projection.profile, 'adjacent');
      const projEvt = statuses.find((s) => s.state === 'COLD_RESUME_PROJECTION');
      assert.equal(projEvt?.classifierSource, 'semantic');

      // 4. coldResumeMode='ask' -> confirmColdResume chooses 'compact'
      const compactAsk = await prepareTurnLedger({
        mode: 'project', workspaceDir: dir, scopeKey, history: longHist, prompt: 'continue',
        nextProvider: 'anthropic', nextModelId: 'claude-sonnet-4-5', nextIsStrictCoordinator: false,
        settings: { coldResumeMode: 'ask' }, emitStatus: () => {},
        confirmColdResume: async () => 'compact',
      });
      assert.equal(compactAsk.projection.projected, true);
      assert.ok(compactAsk.coldResumeMessages && compactAsk.coldResumeMessages.length > 0);

      // 5. coldResumeMode='ask' -> confirmColdResume via ToolApprovalBroker chooses 'full'
      const broker = new ToolApprovalBroker();
      const askStatuses: Array<Record<string, unknown>> = [];
      const confirmColdResume = createColdResumeConfirmer({
        approvalBroker: broker, runId: 'run-ask', nodeId: 'node-intent', mode: 'project',
        emitStatus: (s) => {
          askStatuses.push(s);
          if (s.state === 'TOOL_APPROVAL_REQUIRED') {
            broker.resolveApproval(String(s.approvalId), { approved: true, action: 'full' });
          }
        },
      });
      const fullAsk = await prepareTurnLedger({
        mode: 'project', workspaceDir: dir, scopeKey, history: longHist, prompt: 'continue',
        nextProvider: 'anthropic', nextModelId: 'claude-sonnet-4-5', nextIsStrictCoordinator: false,
        settings: { coldResumeMode: 'ask' }, emitStatus: () => {}, confirmColdResume,
      });
      assert.equal(fullAsk.projection.projected, false);
      assert.equal(fullAsk.projection.reason, 'mode_full');
      assert.equal(fullAsk.coldResumeMessages, undefined);
      const reqEvt = askStatuses.find((s) => s.state === 'TOOL_APPROVAL_REQUIRED');
      assert.equal(reqEvt?.conflictKind, 'cold_resume');

      // 6. rebuildLedgerFromTranscript drops reverted turns, segments, and stale lastTurnIndex
      const rebuilt = rebuildLedgerFromTranscript({
        mode: 'project', workspaceDir: dir, scopeKey,
        transcript: [makeTurn(0, 'user', 'Initial prompt'), makeTurn(1, 'assistant', 'Initial reply')],
      });
      assert.equal(rebuilt.lastTurnIndex, 1);
      assert.equal(rebuilt.segments.length, 0);
      const reloaded = loadChatLedger({ mode: 'project', workspaceDir: dir, scopeKey });
      assert.equal(reloaded.lastTurnIndex, 1);
      assert.equal(reloaded.currentTask, 'Initial prompt');

      // 7. Missing ledger on a legacy/imported long chat lazily backfills segments before projection
      const legacyScope = 'project:ws1:node-legacy';
      const legacyRes = await prepareTurnLedger({
        mode: 'project', workspaceDir: dir, scopeKey: legacyScope, history: longHist, prompt: 'continue',
        nextProvider: 'anthropic', nextModelId: 'claude-sonnet-4-5', nextIsStrictCoordinator: false,
        emitStatus: () => {},
      });
      assert.equal(legacyRes.projection.projected, true);
      assert.ok(legacyRes.ledger.segments.length >= 1);
      assert.ok(legacyRes.coldResumeMessages?.[0]?.content.includes('Sealed Topic Segments'));
    } finally {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows handle lag */ }
    }
  });
});
