/**
 * @fileoverview Tests for agent turn efficiency: tool batching directives,
 * serial single-read nudge in StepReminderTracker, and bookkeeping step classification.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildSubAgentContext } from '../src/server/subagents/subagent-context.helper.ts';
import { buildAgentMessages } from '../src/server/turns/agent-turn-fallback.ts';
import { isBookkeepingOnlyStep, StepReminderTracker } from '../src/server/turns/runtime/step-reminders.helper.ts';

describe('Agent Turn Efficiency (Batching, Serial Nudge & Bookkeeping Exemption)', () => {
  it('includes tool batching directive only when tools are enabled and in sub-agents', () => {
    const withTools = buildAgentMessages({ mode: 'project', prompt: 'Inspect repo' }, [], { toolsEnabled: true })[0]!.content;
    assert.match(withTools, /Efficiency: Batch independent tool calls in a single response/);

    const withoutTools = buildAgentMessages({ mode: 'project', prompt: 'Chat only' }, [], { toolsEnabled: false })[0]!.content;
    assert.doesNotMatch(withoutTools, /Batch independent tool calls/);

    const sub = buildSubAgentContext({
      childRole: 'subagent',
      task: 'Inspect files',
      parentTarget: { mode: 'project', provider: 'openai', modelId: 'gpt-4o' },
      rt: null,
      subCkptId: 'ckpt-eff',
      provider: 'openai',
      modelId: 'gpt-4o',
      apiKeyId: null,
      signal: new AbortController().signal,
    });
    assert.match(sub.messages[0]!.content, /Batch independent read_file\/search_files calls in one response/);
  });

  it('classifies pure bookkeeping tool steps correctly', () => {
    assert.equal(isBookkeepingOnlyStep([]), false);
    assert.equal(isBookkeepingOnlyStep([{ id: '1', name: 'set_tasks', arguments: {} }]), true);
    assert.equal(isBookkeepingOnlyStep([{ id: '1', name: 'load_skill', arguments: { name: 'a' } }, { id: '2', name: 'update_task', arguments: {} }]), true);
    assert.equal(isBookkeepingOnlyStep([{ id: '1', name: 'list_capabilities', arguments: {} }]), true);
    assert.equal(isBookkeepingOnlyStep([{ id: '1', name: 'load_skill', arguments: {} }, { id: '2', name: 'read_file', arguments: {} }]), false);
    assert.equal(isBookkeepingOnlyStep([{ id: '1', name: 'read_file', arguments: {} }]), false);
    assert.equal(isBookkeepingOnlyStep([{ id: '1', name: 'run_shell', arguments: {} }]), false);
  });

  it('fires serial_batch_nudge once on 4th consecutive single read/search step and resets on batch/mutation', () => {
    const tracker = new StepReminderTracker();
    const runStep = (step: number, names: string[]) => {
      const calls = names.map((name, i) => ({ id: `c-${step}-${i}`, name, arguments: { path: `f${i}.ts` } }));
      const stepToolMsgs = calls.map((c) => ({ role: 'tool' as const, toolCallId: c.id, toolName: c.name, content: 'ok' }));
      const messages = [...stepToolMsgs];
      const kinds = tracker.applyAfterToolStep({
        step,
        maxSteps: 20,
        calls,
        stepToolMsgs,
        messages,
        consecutiveErrorSteps: 0,
        plannerEscalated: false,
      });
      return { kinds, lastMsg: messages.at(-1)!.content };
    };

    // 3 single reads -> no nudge yet
    assert.equal(runStep(0, ['read_file']).kinds.includes('serial_batch_nudge'), false);
    assert.equal(runStep(1, ['search_files']).kinds.includes('serial_batch_nudge'), false);
    assert.equal(runStep(2, ['list_files']).kinds.includes('serial_batch_nudge'), false);

    // Batched step resets streak
    assert.equal(runStep(3, ['read_file', 'read_file']).kinds.includes('serial_batch_nudge'), false);
    assert.equal(runStep(4, ['read_file']).kinds.includes('serial_batch_nudge'), false);
    assert.equal(runStep(5, ['read_file']).kinds.includes('serial_batch_nudge'), false);
    assert.equal(runStep(6, ['read_file']).kinds.includes('serial_batch_nudge'), false);

    // 4th consecutive single read -> fires once and appends <system_reminder>
    const fourth = runStep(7, ['search_memory']);
    assert.equal(fourth.kinds.includes('serial_batch_nudge'), true);
    assert.match(fourth.lastMsg, /<system_reminder>[\s\S]*4 consecutive single-tool read\/search calls[\s\S]*<\/system_reminder>/);

    // 5th consecutive single read -> does NOT fire again
    assert.equal(runStep(8, ['read_file']).kinds.includes('serial_batch_nudge'), false);
  });
});
