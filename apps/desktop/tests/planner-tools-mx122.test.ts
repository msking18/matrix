import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { NormalizedToolDefinition } from '../../../packages/shared-types/src/index.ts';
import { createCoordinatorEditGuard, filterStrictCoordinatorTools } from '../src/server/turns/guards/strict-coordinator.helper.ts';
import { buildStepWireMessages } from '../src/server/turns/context/context-compactor.helper.ts';
import { getModeToolDefinitions } from '../src/server/turns/tools/agent-tools-defs.ts';

const mkTool = (name: string): NormalizedToolDefinition => ({
  name,
  description: name,
  parameters: { type: 'object', properties: {} },
});

describe('MX-122 (migrated): Strict Coordinator tool access & compaction', () => {
  it('filters out heavy mutating and shell tools while keeping read, edit_file, and delegation tools', () => {
    const all = [
      mkTool('read_file'), mkTool('list_files'), mkTool('search_files'), mkTool('search_memory'),
      mkTool('write_file'), mkTool('edit_file'), mkTool('multi_edit'), mkTool('delete_file'), mkTool('run_shell'), mkTool('spawn_subagent'), mkTool('spawn_swarm'),
    ];
    const filtered = (filterStrictCoordinatorTools(all) ?? []).map((t) => t.name);
    assert.deepEqual(filtered, ['read_file', 'list_files', 'search_files', 'search_memory', 'edit_file', 'spawn_subagent', 'spawn_swarm']);
  });

  it('retires consult_planner from project tool definitions and enforces bounded edit_file escape hatch', () => {
    assert.equal(getModeToolDefinitions('project').some((t) => t.name === 'consult_planner'), false);
    const guard = createCoordinatorEditGuard(2, 40);
    assert.equal(guard.check({ oldText: 'a', newText: 'b' }), null);
    guard.recordSuccess();
    assert.equal(guard.check({ oldText: 'c', newText: 'd' }), null);
    guard.recordSuccess();
    assert.match(guard.check({ oldText: 'e', newText: 'f' }) ?? '', /Delegate/);
  });

  it('masks older read_file tool outputs across later tool rounds', () => {
    const readOut = 'line\n'.repeat(200);
    const msgs = [
      { role: 'user' as const, content: 'start' },
      { role: 'assistant' as const, content: '', toolCalls: [{ id: 'c2', name: 'read_file', arguments: { filePath: 'a.ts' } }] },
      { role: 'tool' as const, toolCallId: 'c2', toolName: 'read_file', content: readOut },
      { role: 'assistant' as const, content: '', toolCalls: [{ id: 'c3', name: 'read_file', arguments: { filePath: 'b.ts' } }] },
      { role: 'tool' as const, toolCallId: 'c3', toolName: 'read_file', content: 'ok' },
      { role: 'assistant' as const, content: '', toolCalls: [{ id: 'c4', name: 'read_file', arguments: { filePath: 'c.ts' } }] },
      { role: 'tool' as const, toolCallId: 'c4', toolName: 'read_file', content: 'ok' },
      { role: 'assistant' as const, content: '', toolCalls: [{ id: 'c5', name: 'read_file', arguments: { filePath: 'd.ts' } }] },
      { role: 'tool' as const, toolCallId: 'c5', toolName: 'read_file', content: 'ok' },
      { role: 'assistant' as const, content: '', toolCalls: [{ id: 'c6', name: 'read_file', arguments: { filePath: 'e.ts' } }] },
      { role: 'tool' as const, toolCallId: 'c6', toolName: 'read_file', content: 'ok' },
      { role: 'assistant' as const, content: '', toolCalls: [{ id: 'c7', name: 'read_file', arguments: { filePath: 'f.ts' } }] },
      { role: 'tool' as const, toolCallId: 'c7', toolName: 'read_file', content: 'ok' },
    ];
    const wired = buildStepWireMessages(msgs);
    assert.match(wired[2]?.content ?? '', /inspected in step/);
  });
});
