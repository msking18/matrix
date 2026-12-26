/**
 * @fileoverview Tests for MX-132 agent usage visibility, strict user ceiling clamping,
 * sub-agent/swarm budget delegation, and live mid-run budget enforcement.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { LLMProviderAdapter, StreamChunk } from '../../../../packages/shared-types/src/index.ts';
import {
  clampDelegationBudget,
  executeBudgetTool,
  resolveUserBudgetCeiling,
  type UsageAndBudgetSnapshot,
} from '../src/server/turns/context/budget-telemetry.helper.ts';
import { executeSwarmTool } from '../src/server/turns/tools/agent-tools-swarm.helper.ts';
import { buildSubAgentContext } from '../src/server/subagents/subagent-context.helper.ts';
import { SubAgentManager } from '../src/server/subagents/subagent-manager.ts';
import { runSubAgentDelegation } from '../src/server/subagents/subagent-runner.ts';

describe('MX-132 agent usage & budget tools', () => {
  it('resolveUserBudgetCeiling computes strict remaining spend, token, and step ceilings', () => {
    const ceiling = resolveUserBudgetCeiling({
      dailyBudgetUsd: 10,
      monthlyBudgetUsd: 50,
      todaySpendUsd: 8,
      monthSpendUsd: 49,
      maxSubAgentSteps: 20,
      defaultSwarmBudgetTokens: 100_000,
      keyDailyTokenLimit: 50_000,
      keyDailyTokensUsed: 30_000,
    });
    assert.equal(ceiling.remainingDailyUsd, 2);
    assert.equal(ceiling.remainingMonthlyUsd, 1);
    assert.equal(ceiling.maxRemainingUsd, 1); // min(2, 1)
    assert.equal(ceiling.remainingKeyDailyTokens, 20_000);
    assert.equal(ceiling.maxRemainingTokens, 20_000); // min(20k, 100k)
    assert.equal(ceiling.maxSubAgentSteps, 20);
  });

  it('clampDelegationBudget strictly clamps requests and flags exhausted ceilings', () => {
    const ceiling = { maxRemainingUsd: 2.5, maxRemainingTokens: 10_000, maxSubAgentSteps: 15 };
    const clamped = clampDelegationBudget({ budgetUsd: 50, budgetTokens: 99_999, maxSteps: 80 }, ceiling);
    assert.equal(clamped.exhausted, false);
    assert.equal(clamped.clamped, true);
    assert.equal(clamped.applied.budgetUsd, 2.5);
    assert.equal(clamped.applied.budgetTokens, 10_000);
    assert.equal(clamped.applied.maxSteps, 15);
    assert.equal(clamped.reasons.length, 3);

    const ok = clampDelegationBudget({ budgetUsd: 1, budgetTokens: 5_000, maxSteps: 5 }, ceiling);
    assert.equal(ok.clamped, false);
    assert.equal(ok.applied.budgetUsd, 1);
    assert.equal(ok.applied.budgetTokens, 5_000);
    assert.equal(ok.applied.maxSteps, 5);

    const exh = clampDelegationBudget({ budgetUsd: 1 }, { maxRemainingUsd: 0, maxRemainingTokens: null, maxSubAgentSteps: 10 });
    assert.equal(exh.exhausted, true);
  });

  it('executeBudgetTool handles get_usage_and_budget and set_subagent_budget', () => {
    const snap: UsageAndBudgetSnapshot = {
      turn: {
        step: 2, maxSteps: 50, inputTokens: 100, outputTokens: 50, cachedReadTokens: 0,
        cachedWriteTokens: 0, reasoningTokens: 0, totalTokens: 150, costUsd: 0.01,
        resolvedModel: 'gpt-4o', contextUsedTokens: 100, effectiveContextTokens: 1000, contextUtilizationPct: 10,
      },
      scope: { mode: 'project', nodeId: 'n1', sessionTokens: 500, sessionCostUsd: 0.05 },
      userCeilings: resolveUserBudgetCeiling({ dailyBudgetUsd: 10, monthlyBudgetUsd: 100 }),
      activeDelegations: { subAgents: [{ id: 'sub-1', role: 'coder', status: 'RUNNING', totalTokens: 100, costUsd: 0.01 }], swarms: [] },
    };
    const out1 = executeBudgetTool('get_usage_and_budget', {}, { getUsageAndBudget: () => snap });
    assert.ok(out1);
    const parsed1 = JSON.parse(out1) as { ok: boolean; activeDelegations?: unknown };
    assert.equal(parsed1.ok, true);
    assert.ok(parsed1.activeDelegations);

    const out2 = executeBudgetTool('get_usage_and_budget', { includeDelegations: false }, { getUsageAndBudget: () => snap });
    assert.equal((JSON.parse(out2!) as { activeDelegations?: unknown }).activeDelegations, undefined);

    const out3 = executeBudgetTool('set_subagent_budget', { targetType: 'subagent', targetId: 'sub-1', budgetTokens: 2000 }, {
      setDelegationBudget: (inp) => ({ ok: true, targetType: inp.targetType, targetId: inp.targetId, applied: { budgetUsd: null, budgetTokens: inp.budgetTokens ?? null } }),
    });
    assert.equal((JSON.parse(out3!) as { ok: boolean; targetId: string }).targetId, 'sub-1');
    assert.equal(executeBudgetTool('read_file', {}, {}), null);
  });

  it('child sub-agents can call get_usage_and_budget but NOT set_subagent_budget', () => {
    const ctrl = new AbortController();
    const { tools } = buildSubAgentContext({
      childRole: 'coder',
      task: 'Inspect files',
      parentTarget: { mode: 'project', projectId: 'p1', nodeId: 'n1', provider: 'openai', modelId: 'gpt-4o' },
      rt: null,
      subCkptId: 'ckpt-1',
      provider: 'openai',
      modelId: 'gpt-4o',
      apiKeyId: null,
      signal: ctrl.signal,
    });
    const names = new Set(tools.map((t) => t.name));
    assert.ok(names.has('get_usage_and_budget'));
    assert.ok(!names.has('set_subagent_budget'));
    assert.ok(!names.has('set_tasks'));
    assert.ok(names.has('list_tasks'));
    assert.ok(names.has('update_task'));
  });

  it('runSubAgentDelegation aborts live mid-run when budgetTokens is exceeded', async () => {
    const ctrl = new AbortController();
    let seenTokens = 0;
    const fakeAdapter = {
      provider: 'openai',
      async *chatStream(): AsyncGenerator<StreamChunk> {
        yield { type: 'text', text: 'working...' };
        yield { type: 'usage', usage: { inputTokens: 1000, outputTokens: 500, totalTokens: 1500, exactCostUsd: 0.25, resolvedModelId: 'gpt-4o' } };
        yield { type: 'text', text: 'should not reach here' };
      },
    } as unknown as LLMProviderAdapter;

    const res = await runSubAgentDelegation({
      task: 'Do work',
      role: 'coder',
      depth: 0,
      budgetTokens: 1000,
      onLiveUsage: (u) => { seenTokens = u.totalTokens; },
      parentTarget: { mode: 'project', projectId: 'p1', nodeId: 'n1', provider: 'openai', modelId: 'gpt-4o' },
      rt: null,
      signal: ctrl.signal,
      emitProgress: () => {},
      resolveAdapter: async () => ({ adapter: fakeAdapter, apiKeyId: null }),
      executeTool: async () => ({ output: 'ok' }),
    });
    assert.equal(res.ok, false);
    assert.equal(seenTokens, 1500);
    assert.match(String(res.error ?? ''), /budget exceeded/i);
  });

  it('executeSwarmTool clamps spawn_swarm budgets to user ceiling and blocks when exhausted', async () => {
    let captured: { budgetUsd?: number | null; budgetTokens?: number } | null = null;
    const mockOrchestrator = {
      spawnSwarm: async (inp: { budgetUsd?: number | null; budgetTokens?: number }) => {
        captured = inp;
        return { session: { id: 'sw-1', status: 'RUNNING' }, workers: [] };
      },
    };
    const resStr = await executeSwarmTool(
      {
        mode: 'project',
        projectId: 'p1',
        swarmOrchestrator: mockOrchestrator as never,
        getBudgetCeiling: () => resolveUserBudgetCeiling({ dailyBudgetUsd: 5, monthlyBudgetUsd: 50, keyDailyTokenLimit: 4000 }),
      },
      { id: 'c1', name: 'spawn_swarm', arguments: { title: 'Test', budgetUsd: 100, budgetTokens: 99_000, workers: [{ name: 'w1', task: 't' }] } },
    );
    const res = JSON.parse(resStr) as { ok: boolean; clamped?: boolean };
    assert.equal(res.ok, true);
    assert.equal(res.clamped, true);
    assert.equal(captured?.budgetUsd, 5);
    assert.equal(captured?.budgetTokens, 4000);

    const blockedStr = await executeSwarmTool(
      {
        mode: 'project',
        projectId: 'p1',
        swarmOrchestrator: mockOrchestrator as never,
        getBudgetCeiling: () => resolveUserBudgetCeiling({ dailyBudgetUsd: 5, todaySpendUsd: 5 }),
      },
      { id: 'c2', name: 'spawn_swarm', arguments: { title: 'Test2', workers: [{ name: 'w1', task: 't' }] } },
    );
    const blocked = JSON.parse(blockedStr) as { ok: boolean; error?: string };
    assert.equal(blocked.ok, false);
    assert.match(String(blocked.error ?? ''), /exhausted/i);
  });

  it('SubAgentManager does not double-count costUsd/totalTokens when onLiveUsage fires before completion', async () => {
    const mgr = new SubAgentManager();
    const fakeAdapter = {
      provider: 'openai',
      async *chatStream(): AsyncGenerator<StreamChunk> {
        yield { type: 'text', text: 'done' };
        yield { type: 'usage', usage: { inputTokens: 1000, outputTokens: 500, totalTokens: 1500, exactCostUsd: 0.25, resolvedModelId: 'gpt-4o' } };
      },
    } as unknown as LLMProviderAdapter;

    const spawned = await mgr.spawn({
      task: 'Short check',
      role: 'coder',
      depth: 0,
      parentTarget: { mode: 'project', projectId: 'p1', nodeId: 'n1', provider: 'openai', modelId: 'gpt-4o' },
      rt: null,
      settings: { customPricingCatalog: { 'gpt-4o': { inputPer1mUsd: 100, outputPer1mUsd: 300 } } } as never,
      emitProgress: () => {},
      resolveAdapter: async () => ({ adapter: fakeAdapter, apiKeyId: null }),
      executeTool: async () => ({ output: 'ok' }),
    });
    const subagentId = String(spawned.subagentId);
    const run = mgr.get(subagentId);
    assert.ok(run);
    assert.equal(run.totalTokens, 1500);
    // 1000 * 100 / 1M + 500 * 300 / 1M = 0.10 + 0.15 = 0.25 (not doubled to 0.50)
    assert.ok(Math.abs(run.costUsd - 0.25) < 1e-6, `Expected ~0.25, got ${run.costUsd}`);
  });

  it('runSubAgentDelegation requests a tool-less wrap-up summary when maxSteps is reached mid-tool-loop', async () => {
    const ctrl = new AbortController();
    let callCount = 0;
    const fakeAdapter = {
      provider: 'openai',
      async *chatStream(req: { tools?: unknown[] }): AsyncGenerator<StreamChunk> {
        callCount++;
        if (callCount === 1) {
          yield { type: 'tool_call', toolCall: { id: 'tc-1', name: 'read_file', arguments: { filePath: 'README.md' } } };
        } else {
          assert.equal(req.tools?.length ?? 0, 0);
          yield { type: 'text', text: 'Wrap-up report: inspected README.md.' };
        }
      },
    } as unknown as LLMProviderAdapter;

    const res = await runSubAgentDelegation({
      task: 'Inspect README',
      role: 'coder',
      depth: 0,
      maxSteps: 1,
      parentTarget: { mode: 'project', projectId: 'p1', nodeId: 'n1', provider: 'openai', modelId: 'gpt-4o' },
      rt: null,
      signal: ctrl.signal,
      emitProgress: () => {},
      resolveAdapter: async () => ({ adapter: fakeAdapter, apiKeyId: null }),
      executeTool: async () => ({ output: 'hello readme' }),
    });
    assert.equal(res.ok, true);
    assert.equal(callCount, 2);
    assert.match(String(res.summary ?? ''), /Wrap-up report/);
  });
});
