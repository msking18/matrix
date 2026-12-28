/**
 * @fileoverview MX-140 prompt caching parity tests: 4-slot rolling breakpoints (`pastTail` +
 * `lastTool`), Anthropic `tools` tail & 4-block cap, frozen auto-epoch compaction reuse,
 * OpenRouter sticky upstream provider pinning, and `sumTx` cache hit extraction.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { buildAnthropicPayload } from '../../../packages/llm-gateway/src/adapters/anthropic-payload.helper.ts';
import type { ChatMessage } from '../../../packages/shared-types/src/index.ts';
import type { PersistedTurnView } from '../src/ipc/harness-contracts.ts';
import { CustomizationsScanner } from '../src/server/customizations/customizations-scanner.ts';
import { SkillsManagerService } from '../src/server/customizations/skills-manager-service.ts';
import { buildAgentMessages } from '../src/server/turns/agent-turn-fallback.ts';
import { buildStepWireMessages } from '../src/server/turns/context/context-compactor.helper.ts';
import { buildEpochManagedHistory, computeEffectiveContextBudget } from '../src/server/turns/context/context-window.helper.ts';
import { resolveInitialStickyUpstream, resolveStepCacheOptions, resolveStepWireOptions } from '../src/server/turns/context/prompt-cache.helper.ts';
import { addUsageSample, createUsageAccumulator } from '../src/server/turns/context/turn-usage-recorder.ts';
import { sumTx } from '../src/ui/views/node-harness-helpers.js';

function makeTurn(i: number, role: 'user' | 'assistant', content: string): PersistedTurnView {
  return {
    id: `t-${i}`, turnIndex: i, role, status: 'COMPLETED', provider: 'anthropic', modelId: 'claude-sonnet-4-5',
    content, reasoningText: '', attachments: [], skills: [], mcpTools: [], costUsd: 0, totalTokens: 0,
    createdAt: `2026-12-26T00:00:${String(i).padStart(2, '0')}Z`,
  };
}

describe('MX-140: Prompt Caching 95%-99% Parity', () => {
  it('sets 4-slot rolling breakpoints (system, pastTail, currentUser, lastTool) and keeps advancing lastTool after masking', () => {
    const big = 'line\n'.repeat(600);
    const msgs: ChatMessage[] = [
      { role: 'system', content: 'Static sys' },
      { role: 'user', content: 'Turn 1 user' },
      { role: 'assistant', content: 'Turn 1 assistant' },
      { role: 'user', content: 'Turn 2 user', attachments: [{ kind: 'image', name: 'shot.png', mimeType: 'image/png', contentBase64: 'iVBORw0KGgo=' }] },
    ];
    for (let s = 1; s <= 14; s += 1) {
      msgs.push({ role: 'assistant', content: '', toolCalls: [{ id: `c${s}`, name: 'read_file', arguments: { filePath: `f${s}.ts` } }] });
      msgs.push({ role: 'tool', toolCallId: `c${s}`, toolName: 'read_file', content: big });
    }
    const wired = buildStepWireMessages(msgs, { keepRecentToolSteps: 4, minMaskChars: 2400, maskThresholdChars: 10_000, maskBatchStride: 4 });
    const bps = wired.map((m, i) => (m.cacheBreakpoint ? i : -1)).filter((i) => i >= 0);
    assert.deepEqual(bps, [0, 2, 3, wired.length - 1]);
    // Ensure earlier tool output WAS masked while rolling breakpoint stayed at the latest tool result
    assert.match(wired[5]!.content, /^\[read_file f1\.ts/);
    assert.equal(wired.at(-1)!.cacheBreakpoint, true);

    // Below threshold, image attachments are preserved even after >= 2 tool rounds
    const shortImgMsgs: ChatMessage[] = [
      { role: 'system', content: 'Static sys' },
      { role: 'user', content: 'Inspect image', attachments: [{ kind: 'image', name: 'ui.png', mimeType: 'image/png', contentBase64: 'iVBORw0KGgo=' }] },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'list_files', arguments: {} }] },
      { role: 'tool', toolCallId: 'c1', toolName: 'list_files', content: 'a.ts' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c2', name: 'read_file', arguments: { filePath: 'a.ts' } }] },
      { role: 'tool', toolCallId: 'c2', toolName: 'read_file', content: 'const a = 1;' },
    ];
    const kept = buildStepWireMessages(shortImgMsgs, resolveStepWireOptions(200_000));
    assert.equal(kept[1]!.attachments?.length, 1);
  });

  it('hardens Anthropic payload with tools-tail fallback, tool_use breakpoint, and <= 4 cache_control blocks', () => {
    const noSys = buildAnthropicPayload({
      modelId: 'claude-sonnet-4-5',
      role: 'coder',
      tools: [{ name: 'read_file', description: 'Read', parametersSchema: { type: 'object', properties: {} } }],
      messages: [
        { role: 'user', content: 'u1', cacheBreakpoint: true },
        { role: 'assistant', content: '', toolCalls: [{ id: 'tc1', name: 'read_file', arguments: {} }], cacheBreakpoint: true },
        { role: 'tool', toolCallId: 'tc1', content: 'ok', cacheBreakpoint: true },
        { role: 'user', content: 'u2', cacheBreakpoint: true },
      ],
    });
    const tools = noSys.tools as Array<Record<string, unknown>>;
    assert.deepEqual(tools.at(-1)?.cache_control, { type: 'ephemeral' });
    const msgs = noSys.messages as Array<{ content: Array<Record<string, unknown>> }>;
    const countBp = (arr: Array<Record<string, unknown>>) => arr.filter((b) => 'cache_control' in b).length;
    const totalBp = countBp(tools) + msgs.reduce((s, m) => s + (Array.isArray(m.content) ? countBp(m.content) : 0), 0);
    assert.equal(totalBp, 4);
    assert.equal('cache_control' in (msgs[0]!.content[0] ?? {}), false, 'Earliest overflow message breakpoint should be dropped');
    assert.deepEqual(msgs[1]!.content[0]?.cache_control, { type: 'ephemeral' }, 'Empty-content assistant tool_use breakpoint preserved');
  });

  it('reuses frozen auto-epoch compaction byte-identically while tail fits and clears it on up-model re-fit', () => {
    const history = Array.from({ length: 14 }, (_, i) => makeTurn(i, i % 2 === 0 ? 'user' : 'assistant', `Turn ${i}: ${'x'.repeat(1_800)}`));
    const small = computeEffectiveContextBudget({ provider: 'ollama', modelId: 'qwen3:8b', contextWindow: 8_192, maxOutputTokens: 2_048, thinkingLevel: 'off' });
    const large = computeEffectiveContextBudget({ provider: 'anthropic', modelId: 'claude-sonnet-4-5', contextWindow: 200_000, thinkingLevel: 'off' });

    const first = buildEpochManagedHistory({ history, budget: small, systemTokens: 400 });
    assert.equal(first.compacted, true);
    assert.ok(first.nextFrozenEpoch);

    // Append a small follow-up turn; frozen epoch block MUST stay byte-identical
    const nextHist = [...history, makeTurn(14, 'user', 'tiny follow-up')];
    const second = buildEpochManagedHistory({ history: nextHist, budget: small, systemTokens: 400, frozenEpoch: first.nextFrozenEpoch! });
    assert.equal(second.compacted, true);
    assert.equal(second.messages[0]?.content, first.nextFrozenEpoch!.blockContent);
    assert.equal(second.nextFrozenEpoch?.compactedUpToTurnIndex, first.nextFrozenEpoch!.compactedUpToTurnIndex);

    // Switching up to a larger model clears the frozen epoch non-destructively
    const up = buildEpochManagedHistory({ history: nextHist, budget: large, systemTokens: 400, frozenEpoch: first.nextFrozenEpoch! });
    assert.equal(up.compacted, false);
    assert.equal(up.nextFrozenEpoch, null);
    assert.equal(up.messages.length, nextHist.length);
  });

  it('pins sticky upstream provider on OpenRouter while warm and records it in usage accumulator', () => {
    const acc = createUsageAccumulator('deepseek/deepseek-v4.1-flash-1214');
    addUsageSample(acc, { inputTokens: 100, outputTokens: 20, upstreamProviderName: 'OpenRouter' });
    assert.equal(acc.upstreamProvider, null);
    addUsageSample(acc, { inputTokens: 100, outputTokens: 20, upstreamProviderName: 'DeepInfra' });
    assert.equal(acc.upstreamProvider, 'DeepInfra');

    const warmSticky = resolveInitialStickyUpstream('openrouter', { cacheState: { isWarm: true }, ledger: { lastExecutedModel: { stickyUpstreamProvider: 'DeepInfra' } } });
    assert.equal(warmSticky, 'DeepInfra');
    assert.equal(resolveInitialStickyUpstream('openrouter', { cacheState: { isWarm: false }, ledger: { lastExecutedModel: { stickyUpstreamProvider: 'DeepInfra' } } }), undefined);
    assert.deepEqual(
      resolveStepCacheOptions({ provider: 'openrouter', settings: { autoFallbackEnabled: true, anthropicCacheTtl: '1h' }, stickyUpstreamProvider: warmSticky }),
      { cacheTtl: 'extended', openRouterProviderPrefs: { order: ['DeepInfra'], allowFallbacks: true } },
    );
    assert.deepEqual(
      resolveStepCacheOptions({ provider: 'openrouter', settings: { autoFallbackEnabled: false, zeroRetentionMode: true } }),
      { openRouterProviderPrefs: { allowFallbacks: false, zdr: true } },
    );
    assert.deepEqual(
      resolveStepCacheOptions({ provider: 'openrouter', settings: { autoFallbackEnabled: true, zeroRetentionMode: false } }),
      { openRouterProviderPrefs: { allowFallbacks: true } },
    );
  });

  it('extracts cachedRead and cachedWrite totals from turn_completed events in sumTx', () => {
    const totals = sumTx([
      {
        costUsd: 0.002, totalTokens: 0,
        events: [
          { eventType: 'status', payload: { streamEventType: 'turn_completed', inputTokens: 58954, outputTokens: 1224, cachedReadTokens: 46208, cachedWriteTokens: 1000, totalTokens: 60178, costUsd: 0.00185 } },
        ],
      },
      { costUsd: 0.001, totalTokens: 1000, inputTokens: 800, outputTokens: 200, cachedReadTokens: 700, cachedWriteTokens: 0 },
    ]);
    assert.equal(totals.inTok, 59754);
    assert.equal(totals.outTok, 1424);
    assert.equal(totals.cachedRead, 46908);
    assert.equal(totals.cachedWrite, 1000);
    assert.equal(totals.tokens, 61178);
  });

  it('hoists alwaysApply rule-triggered skills and MCP index into system prompt so follow-up turns stay bare', () => {
    const root = mkdtempSync(join(tmpdir(), 'mtx-mx140-sys-'));
    try {
      const homeDir = join(root, 'home');
      const wsDir = join(root, 'ws');
      mkdirSync(join(homeDir, '.matrix'), { recursive: true });
      mkdirSync(join(wsDir, '.matrix', 'rules'), { recursive: true });
      mkdirSync(join(wsDir, '.matrix', 'skills', 'always-guide'), { recursive: true });
      writeFileSync(join(wsDir, '.matrix', 'rules', 'req.md'), '---\nalwaysApply: true\nskills: [always-guide]\n---\nFOLLOW_ALWAYS_RULE\n', 'utf8');
      writeFileSync(join(wsDir, '.matrix', 'skills', 'always-guide', 'SKILL.md'), '---\nname: always-guide\ndescription: Always active.\n---\nALWAYS_SKILL_BODY\n', 'utf8');
      const scanner = new CustomizationsScanner(wsDir, { homeDir });
      const skillsManager = new SkillsManagerService(wsDir, { homeDir });
      const mcpRegistry = {
        listCatalog: () => [{ serverId: 'docs', transport: 'http' as const, mode: 'lazy' as const, enabled: true, scope: 'global' as const, pinnedTools: [{ name: 'search', mode: 'lazy' as const, description: 'Search' }] }],
        getServer: () => null,
      };
      const msgs = buildAgentMessages({ mode: 'project', prompt: 'yes proceed' }, [], { workspaceDir: wsDir, scanner, skillsManager, mcpRegistry, toolsEnabled: true });
      assert.match(msgs[0]!.content, /Available MCP Servers[\s\S]*- docs \(lazy\): search/);
      assert.match(msgs[0]!.content, /Rule-Required Skill Instructions:[\s\S]*ALWAYS_SKILL_BODY/);
      assert.equal(msgs.at(-1)!.content, 'yes proceed');
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it('places modelSwapNotice in <turn_context> so post-swap follow-up turns reuse the exact history prefix', () => {
    const budget = computeEffectiveContextBudget({ provider: 'anthropic', modelId: 'claude-sonnet-4-5', contextWindow: 200_000, thinkingLevel: 'off' });
    const history = [
      makeTurn(0, 'user', 'Create hello.txt'),
      makeTurn(1, 'assistant', 'Created hello.txt.'),
    ];
    const swapNotice = '[Model handoff: switched from openrouter/deepseek to anthropic/claude-sonnet-4-5 (Direct).]';
    const swapMsgs = buildAgentMessages(
      { mode: 'project', prompt: 'Continue' },
      history,
      { contextBudget: budget, modelSwapNotice: swapNotice },
    );
    const warmMsgs = buildAgentMessages(
      { mode: 'project', prompt: 'Continue' },
      history,
      { contextBudget: budget },
    );
    assert.deepEqual(swapMsgs.slice(0, -1), warmMsgs.slice(0, -1), 'system + history prefix must stay byte-identical across swap and follow-up');
    assert.match(swapMsgs.at(-1)!.content, /<turn_context>[\s\S]*Model handoff: switched from openrouter\/deepseek[\s\S]*<\/turn_context>/);
    assert.equal(warmMsgs.at(-1)!.content, 'Continue');
  });
});
