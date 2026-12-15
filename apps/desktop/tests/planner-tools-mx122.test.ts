import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DlpSecretFirewall } from '../../../packages/security-vault/src/index.ts';
import type { LLMProviderAdapter, NormalizedToolCall, NormalizedToolDefinition } from '../../../packages/shared-types/src/index.ts';
import { clipHeadTail, filterPlannerReadOnlyTools, isTrivialContinuationPrompt, runOrchestratorPlanPass, runPlannerConsultation } from '../src/server/turns/orchestrator-planner.helper.ts';
import { buildStepWireMessages } from '../src/server/turns/context-compactor.helper.ts';
import { getModeToolDefinitions } from '../src/server/turns/agent-tools-defs.ts';
import { executeAgentTool } from '../src/server/turns/agent-tools-executor.ts';

const mkTool = (name: string): NormalizedToolDefinition => ({
  name,
  description: name,
  parameters: { type: 'object', properties: {} },
});

describe('MX-122: Planner read-only tool access', () => {
  it('filters out mutating, shell, and delegation tools from Planner toolset', () => {
    const all = [
      mkTool('read_file'), mkTool('list_files'), mkTool('search_files'), mkTool('search_memory'),
      mkTool('write_file'), mkTool('edit_file'), mkTool('delete_file'), mkTool('run_shell'), mkTool('spawn_subagent'),
    ];
    const filtered = filterPlannerReadOnlyTools(all).map((t) => t.name);
    assert.deepEqual(filtered, ['read_file', 'list_files', 'search_files', 'search_memory']);
  });

  it('executes bounded read-only inspection steps and blocks mutating tool calls fail-closed', async () => {
    let callStep = 0;
    const executedCalls: NormalizedToolCall[] = [];
    const adapter: Partial<LLMProviderAdapter> = {
      async *chatStream(req) {
        callStep += 1;
        if (callStep === 1) {
          assert.ok(req.tools?.some((t) => t.name === 'read_file'));
          assert.ok(!req.tools?.some((t) => t.name === 'write_file'));
          yield { type: 'tool_call', toolCall: { id: 'tc1', name: 'read_file', arguments: { filePath: 'src/app.ts' } } };
          yield { type: 'tool_call', toolCall: { id: 'tc2', name: 'write_file', arguments: { filePath: 'src/app.ts', content: 'x' } } };
          return;
        }
        const denialMsg = req.messages.find((m) => m.role === 'tool' && m.toolCallId === 'tc2');
        assert.match(denialMsg?.content ?? '', /restricted to read-only/i);
        const readMsg = req.messages.find((m) => m.role === 'tool' && m.toolCallId === 'tc1');
        assert.match(readMsg?.content ?? '', /export const ok = true/);
        yield { type: 'text', text: '1. Inspect src/app.ts\n2. Update handler cleanly.' };
      },
    };

    const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'Update app handler' },
    ];
    const plan = await runOrchestratorPlanPass({
      input: { mode: 'project', nodeId: 'n1', prompt: 'Update app handler', orchestrate: true },
      target: { scopeKey: 's1', provider: 'anthropic', modelId: 'claude-sonnet-5-5', title: 'Test', turnStore: {} as never, ws: null },
      turnId: 't1',
      thinkingLevel: 'auto',
      settings: { orchestration: { orchestrator: { provider: 'anthropic', modelId: 'claude-opus-5-5' } } },
      messages,
      resolveAdapter: async () => ({ adapter: adapter as LLMProviderAdapter, apiKeyId: null }),
      dlp: new DlpSecretFirewall(),
      sig: new AbortController().signal,
      emit: () => undefined,
      globalRegistry: {} as never,
      tools: [mkTool('read_file'), mkTool('write_file')],
      executeTool: async (c) => {
        executedCalls.push(c);
        return { output: 'export const ok = true;' };
      },
    });

    assert.match(plan ?? '', /Inspect src\/app\.ts/);
    assert.equal(executedCalls.length, 1);
    assert.equal(executedCalls[0]?.name, 'read_file');
    assert.ok(messages.some((m) => m.role === 'system' && m.content.includes('[ORCHESTRATOR PLAN')));
  });

  it('skips upfront planning on trivial continuations and supports mid-run consult_planner escalation', async () => {
    assert.equal(isTrivialContinuationPrompt('continue'), true);
    assert.equal(isTrivialContinuationPrompt('Yes, proceed!'), true);
    assert.equal(isTrivialContinuationPrompt('replan the auth flow'), false);
    assert.equal(isTrivialContinuationPrompt('Add unit tests for login.ts'), false);

    assert.ok(getModeToolDefinitions('project').some((t) => t.name === 'consult_planner'));
    const disabled = await executeAgentTool({ mode: 'project' }, { id: 'c0', name: 'consult_planner', arguments: { reason: 'stuck', statusReport: 'step 1 failed' } });
    assert.match(disabled.output, /unavailable/i);

    const events: Array<Record<string, unknown>> = [];
    const adapter: Partial<LLMProviderAdapter> = {
      async *chatStream(req) {
        assert.match(req.messages.at(-1)?.content ?? '', /Escalation Reason: Test failed twice/);
        yield { type: 'text', text: 'Revised plan: mock the DB pool before running tests.' };
      },
    };
    const revised = await runPlannerConsultation({
      input: { mode: 'project', nodeId: 'n1', prompt: 'Fix tests', orchestrate: true },
      target: { scopeKey: 's1', provider: 'anthropic', modelId: 'claude-sonnet-5-5', title: 'Test', turnStore: {} as never, ws: null },
      turnId: 't2',
      thinkingLevel: 'auto',
      settings: { orchestration: { orchestrator: { provider: 'anthropic', modelId: 'claude-opus-5-5' } } },
      messages: [{ role: 'user', content: 'Fix tests' }],
      resolveAdapter: async () => ({ adapter: adapter as LLMProviderAdapter, apiKeyId: null }),
      dlp: new DlpSecretFirewall(),
      sig: new AbortController().signal,
      emit: (_t, p) => events.push(p),
      globalRegistry: {} as never,
      reason: 'Test failed twice',
      statusReport: 'pytest failed on missing DB',
    });
    assert.match(revised ?? '', /Revised plan/);
    assert.ok(events.some((e) => e.state === 'ORCHESTRATOR_PLAN_READY' && e.isEscalation === true));
  });

  it('preserves tail of long last turn, skips phantom status on "yes, you can proceed", and emits planner thoughts + tool rows', async () => {
    const longLastTurn = `${'Intro context. '.repeat(120)}FINAL_PROPOSAL: get per-channel counts and enrich the remaining accounts.`;
    const clipped = clipHeadTail(longLastTurn, 600);
    assert.ok(clipped.includes('FINAL_PROPOSAL: get per-channel counts'));
    assert.ok(clipped.includes('[middle omitted]'));

    assert.equal(isTrivialContinuationPrompt('yes, you can proceed'), true);

    const emitted: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const skipped = await runOrchestratorPlanPass({
      input: { mode: 'project', nodeId: 'n1', prompt: 'yes, you can proceed', orchestrate: true },
      target: { scopeKey: 's1', provider: 'anthropic', modelId: 'claude-sonnet-5-5', title: 'Test', turnStore: {} as never, ws: null },
      turnId: 't-skip',
      thinkingLevel: 'auto',
      settings: { orchestration: { orchestrator: { provider: 'anthropic', modelId: 'claude-opus-5-5' } } },
      messages: [
        { role: 'assistant', content: longLastTurn },
        { role: 'user', content: 'yes, you can proceed' },
      ],
      resolveAdapter: async () => { throw new Error('should not call adapter on trivial continuation'); },
      dlp: new DlpSecretFirewall(),
      sig: new AbortController().signal,
      emit: (type, payload) => emitted.push({ type, payload }),
      globalRegistry: {} as never,
    });
    assert.equal(skipped, null);
    assert.equal(emitted.length, 0);

    let step = 0;
    const streamEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const adapter: Partial<LLMProviderAdapter> = {
      async *chatStream(req) {
        step += 1;
        assert.equal(req.messages[0]?.cacheBreakpoint, true);
        if (step === 1) {
          assert.ok(req.messages.some((m) => m.role === 'assistant' && m.content.includes('FINAL_PROPOSAL')));
          yield { type: 'thought', text: 'Checking index.ts first.' };
          yield { type: 'tool_call', toolCall: { id: 'p1', name: 'read_file', arguments: { filePath: 'src/index.ts' } } };
          return;
        }
        assert.equal(req.messages.at(-1)?.cacheBreakpoint, true);
        yield { type: 'text', text: '1. Enrich remaining accounts cleanly.' };
      },
    };
    const plan = await runOrchestratorPlanPass({
      input: { mode: 'project', nodeId: 'n1', prompt: 'Implement the per-channel enrichment', orchestrate: true },
      target: { scopeKey: 's1', provider: 'anthropic', modelId: 'claude-sonnet-5-5', title: 'Test', turnStore: {} as never, ws: null },
      turnId: 't-plan',
      thinkingLevel: 'auto',
      settings: { orchestration: { orchestrator: { provider: 'anthropic', modelId: 'claude-opus-5-5' } } },
      messages: [
        { role: 'assistant', content: longLastTurn },
        { role: 'user', content: 'Implement the per-channel enrichment' },
      ],
      resolveAdapter: async () => ({ adapter: adapter as LLMProviderAdapter, apiKeyId: null }),
      dlp: new DlpSecretFirewall(),
      sig: new AbortController().signal,
      emit: (type, payload) => streamEvents.push({ type, payload }),
      globalRegistry: {} as never,
      tools: [mkTool('read_file')],
      executeTool: async () => ({ output: 'console.log("ok");' }),
    });
    assert.match(plan ?? '', /Enrich remaining accounts/);
    assert.equal(streamEvents.filter((e) => e.type === 'status' && e.payload.state === 'ORCHESTRATOR_PLANNING').length, 1);
    assert.ok(streamEvents.some((e) => e.type === 'thought_delta' && e.payload.source === 'planner'));
    assert.ok(streamEvents.some((e) => e.type === 'tool_start' && e.payload.source === 'planner' && e.payload.toolName === 'read_file'));
    assert.ok(streamEvents.some((e) => e.type === 'tool_result' && e.payload.source === 'planner' && e.payload.ok === true));
  });

  it('never masks consult_planner tool output across later tool rounds', () => {
    const planOut = JSON.stringify({ ok: true, revisedPlan: `Decision: go with option A. ${'details '.repeat(120)}` });
    const readOut = 'line\n'.repeat(200);
    const msgs = [
      { role: 'user' as const, content: 'start' },
      { role: 'assistant' as const, content: '', toolCalls: [{ id: 'c1', name: 'consult_planner', arguments: {} }] },
      { role: 'tool' as const, toolCallId: 'c1', toolName: 'consult_planner', content: planOut },
      { role: 'assistant' as const, content: '', toolCalls: [{ id: 'c2', name: 'read_file', arguments: { filePath: 'a.ts' } }] },
      { role: 'tool' as const, toolCallId: 'c2', toolName: 'read_file', content: readOut },
      { role: 'assistant' as const, content: '', toolCalls: [{ id: 'c3', name: 'read_file', arguments: { filePath: 'b.ts' } }] },
      { role: 'tool' as const, toolCallId: 'c3', toolName: 'read_file', content: 'ok' },
      { role: 'assistant' as const, content: '', toolCalls: [{ id: 'c4', name: 'read_file', arguments: { filePath: 'c.ts' } }] },
      { role: 'tool' as const, toolCallId: 'c4', toolName: 'read_file', content: 'ok' },
      { role: 'assistant' as const, content: '', toolCalls: [{ id: 'c5', name: 'read_file', arguments: { filePath: 'd.ts' } }] },
      { role: 'tool' as const, toolCallId: 'c5', toolName: 'read_file', content: 'ok' },
    ];
    const wired = buildStepWireMessages(msgs);
    assert.equal(wired[2]?.content, planOut);
    assert.match(wired[4]?.content ?? '', /inspected in step 2/);
  });
});
