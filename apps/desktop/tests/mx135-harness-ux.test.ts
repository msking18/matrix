/**
 * @fileoverview Tests for MX-135: phase/think streaming parser, ledger artifact extraction,
 * substantive sub-agent/process filtering, sorting, and per-turn grouping.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { BackgroundTaskManager } from '../src/server/turns/runtime/background-task-manager.ts';
import { createTurnStreamTagFilter, stripPhaseMarkers } from '../src/server/turns/context/phase-marker-parser.helper.ts';
import { createEmptyLedger } from '../src/server/turns/ledger/ledger-schema.ts';
import { updateShadowLedgerAfterTurn } from '../src/server/turns/ledger/ledger-updater.ts';
import { groupCompletedByTurn, isSubstantiveSubAgent, sortSubAgentRuns } from '../src/ui/components/inspector/inspector-agents-filter.helper.js';
import { mergeConversationFile } from '../src/ui/components/inspector/harness-inspector-files.js';
import { isSubstantiveProcess, sortProcesses } from '../src/ui/components/inspector/inspector-processes-tab.js';
import { executeAgentTool, getModeToolDefinitions } from '../src/server/turns/tools/agent-tools-executor.ts';

describe('MX-135: Harness Simplification & Inspector Cleanup', () => {
  it('createTurnStreamTagFilter extracts <phase> and stray <think> across chunk boundaries', () => {
    const f = createTurnStreamTagFilter();
    const outText: string[] = [];
    const phases: string[] = [];
    const thoughts: string[] = [];
    for (const chunk of ['<pha', 'se>Inspecting ', 'auth flow</pha', 'se>Hello ', '<thi', 'nk>internal ', 'note</th', 'ink>World!']) {
      const r = f.push(chunk);
      if (r.text) outText.push(r.text);
      phases.push(...r.phases);
      thoughts.push(...r.thoughts);
    }
    const tail = f.flush();
    if (tail.text) outText.push(tail.text);
    phases.push(...tail.phases);
    thoughts.push(...tail.thoughts);

    assert.deepEqual(phases, ['Inspecting auth flow']);
    assert.equal(thoughts.join(''), 'internal note');
    assert.equal(outText.join(''), 'Hello World!');
    assert.equal(stripPhaseMarkers('<phase>Step 1</phase>\nDone.'), 'Done.');
  });

  it('updateShadowLedgerAfterTurn strips <phase> markers and extracts artifacts from tool_diff/tool_result events', () => {
    const ledger = createEmptyLedger('test:mx135');
    const transcript = [
      { id: 't0', turnIndex: 0, role: 'user', status: 'COMPLETED', provider: 'openrouter', modelId: 'm', content: 'Fix auth bug', attachments: [], skills: [], mcpTools: [], costUsd: 0, totalTokens: 10, createdAt: '2026-12-21T00:00:00Z' },
      {
        id: 't1', turnIndex: 1, role: 'assistant', status: 'COMPLETED', provider: 'openrouter', modelId: 'm',
        content: '<phase>Editing</phase>Done.', attachments: [], skills: [], mcpTools: [], costUsd: 0, totalTokens: 20, createdAt: '2026-12-21T00:00:01Z',
        events: [
          { runId: 'r1', turnId: 't1', seq: 1, eventType: 'tool_diff', payload: { filePath: 'src/auth.ts', diffText: '+ok' }, createdAt: '2026-12-21T00:00:01Z' },
          { runId: 'r1', turnId: 't1', seq: 2, eventType: 'tool_result', payload: { editedFile: 'src/login.ts' }, createdAt: '2026-12-21T00:00:01Z' },
        ],
      },
      { id: 't2', turnIndex: 2, role: 'user', status: 'COMPLETED', provider: 'openrouter', modelId: 'm', content: 't2', attachments: [], skills: [], mcpTools: [], costUsd: 0, totalTokens: 10, createdAt: '2026-12-21T00:00:02Z' },
      { id: 't3', turnIndex: 3, role: 'assistant', status: 'COMPLETED', provider: 'openrouter', modelId: 'm', content: 't3', attachments: [], skills: [], mcpTools: [], costUsd: 0, totalTokens: 10, createdAt: '2026-12-21T00:00:03Z' },
      { id: 't4', turnIndex: 4, role: 'user', status: 'COMPLETED', provider: 'openrouter', modelId: 'm', content: 't4', attachments: [], skills: [], mcpTools: [], costUsd: 0, totalTokens: 10, createdAt: '2026-12-21T00:00:04Z' },
      { id: 't5', turnIndex: 5, role: 'assistant', status: 'COMPLETED', provider: 'openrouter', modelId: 'm', content: 't5', attachments: [], skills: [], mcpTools: [], costUsd: 0, totalTokens: 10, createdAt: '2026-12-21T00:00:05Z' },
      { id: 't6', turnIndex: 6, role: 'user', status: 'COMPLETED', provider: 'openrouter', modelId: 'm', content: 'tail1', attachments: [], skills: [], mcpTools: [], costUsd: 0, totalTokens: 10, createdAt: '2026-12-21T00:00:06Z' },
    ];
    const next = updateShadowLedgerAfterTurn({ ledger, transcript: transcript as any, keepLiveTailTurns: 1 });
    assert.equal(next.segments.length, 1);
    assert.ok(!next.segments[0]!.summary.includes('<phase>'));
    assert.ok(next.segments[0]!.artifacts.includes('src/auth.ts'));
    assert.ok(next.segments[0]!.artifacts.includes('src/login.ts'));
  });

  it('Agents tab helpers sort RUNNING-first newest-first, filter routine fast-path runs, and group by turn', () => {
    const runs = [
      { subagentId: 'a', status: 'COMPLETED', createdAt: '2026-12-21T10:00:00Z', fastPath: true, editedFiles: [], parentTurnId: 'turn-1111' },
      { subagentId: 'b', status: 'RUNNING', createdAt: '2026-12-21T09:00:00Z', fastPath: true, editedFiles: [], parentTurnId: 'turn-2222' },
      { subagentId: 'c', status: 'COMPLETED', createdAt: '2026-12-21T11:00:00Z', fastPath: true, editedFiles: ['a.ts'], parentTurnId: 'turn-1111' },
      { subagentId: 'd', status: 'FAILED', createdAt: '2026-12-21T08:00:00Z', fastPath: true, editedFiles: [], parentTurnId: 'turn-3333' },
      { subagentId: 'e', status: 'COMPLETED', createdAt: '2026-12-21T12:00:00Z', isBackground: true, fastPath: false, editedFiles: [], parentTurnId: 'turn-1111' },
    ];
    const sorted = sortSubAgentRuns(runs);
    assert.deepEqual(sorted.map((r) => r.subagentId), ['b', 'e', 'c', 'a', 'd']);
    assert.equal(isSubstantiveSubAgent(runs[0]), false);
    assert.equal(isSubstantiveSubAgent(runs[1]), true);
    assert.equal(isSubstantiveSubAgent(runs[2]), true);
    assert.equal(isSubstantiveSubAgent(runs[3]), true);
    assert.equal(isSubstantiveSubAgent(runs[4]), true);

    const groups = groupCompletedByTurn(sorted.filter((r) => r.status !== 'RUNNING'));
    assert.equal(groups.length, 2);
    assert.equal(groups[0].key, 'turn-1111');
    assert.equal(groups[0].items.length, 3);
  });

  it('Processes tab helpers show strictly background or running tasks and pin running first', () => {
    const tasks = [
      { id: '1', status: 'completed', exitCode: 0, durationMs: 120, startedAt: '2026-12-21T10:00:00Z' },
      { id: '2', status: 'running', startedAt: '2026-12-21T09:00:00Z' },
      { id: '3', status: 'completed', exitCode: 1, durationMs: 50, startedAt: '2026-12-21T11:00:00Z' },
      { id: '4', status: 'completed', exitCode: 0, isBackground: true, startedAt: '2026-12-21T08:00:00Z' },
    ];
    assert.equal(isSubstantiveProcess(tasks[0]), false);
    assert.equal(isSubstantiveProcess(tasks[1]), true);
    assert.equal(isSubstantiveProcess(tasks[2]), false);
    assert.equal(isSubstantiveProcess(tasks[3]), true);
    assert.deepEqual(sortProcesses(tasks).map((t) => t.id), ['2', '3', '1', '4']);
  });

  it('Quick Chat (quick chat) exposes background command tools and allows check/kill without wsDir', async () => {
    const names = new Set(getModeToolDefinitions('quick_chat').map((t) => t.name));
    assert.ok(names.has('start_background_command'));
    assert.ok(names.has('check_background_task'));
    assert.ok(names.has('kill_background_task'));

    const mockBg = {
      list: () => [{ id: 'task-1', kind: 'shell', title: 'tick', status: 'killed', exitCode: 1, startedAt: '2026-12-22T00:00:00Z' }],
      get: (id: string) => (id === 'task-1' ? { id: 'task-1', status: 'killed' } : undefined),
      getTaskOutput: (id: string) => (id === 'task-1' ? { id: 'task-1', status: 'killed', stdoutTail: 'tick 1', stderrTail: '' } : undefined),
      kill: (id: string) => id === 'task-1',
    };
    const chk = await executeAgentTool({ mode: 'quick_chat', conversationId: 'imp-test', backgroundTaskManager: mockBg as any }, { id: 'c1', name: 'check_background_task', arguments: { taskId: 'task-1' } });
    assert.equal(JSON.parse(chk.output).status, 'killed');
    const kl = await executeAgentTool({ mode: 'quick_chat', conversationId: 'imp-test', backgroundTaskManager: mockBg as any, authorizeTool: async () => ({ allowed: true }) }, { id: 'c2', name: 'kill_background_task', arguments: { taskId: 'task-1' } });
    assert.equal(JSON.parse(kl.output).ok, true);
  });

  it('BackgroundTaskManager persists Quick Chat (imp-*) tasks globally across restarts and workspace switches', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'matrix-bg-global-'));
    try {
      const globalPath = path.join(tmp, 'background-tasks.json');
      const wsPath = path.join(tmp, 'ws-tasks.json');
      const mgr1 = new BackgroundTaskManager();
      mgr1.setGlobalStorePath(globalPath);
      const saved = mgr1.recordCompletedTask({ kind: 'shell', command: 'echo hi', title: 'echo hi', cwd: tmp, status: 'completed', exitCode: 0, startedAt: '2026-12-22T00:00:00Z', endedAt: '2026-12-22T00:00:01Z', stdoutTail: 'hi', stderrTail: '', nodeId: 'imp-abc' });
      mgr1.setStorePath(wsPath);
      assert.ok(mgr1.get(saved.id), 'global task survives workspace setStorePath');

      const mgr2 = new BackgroundTaskManager();
      mgr2.setGlobalStorePath(globalPath);
      const reloaded = mgr2.get(saved.id);
      assert.equal(reloaded?.stdoutTail, 'hi');
      assert.equal(reloaded?.nodeId, 'imp-abc');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('runShellCommand leaves isBackground unset while startBackgroundCommand sets isBackground: true', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'matrix-bg-flag-'));
    try {
      const mgr = new BackgroundTaskManager();
      const fg = await mgr.runShellCommand({ command: 'node -e "console.log(1)"', cwd: tmp, bypassSandbox: true });
      assert.equal(fg.ok, true);
      const fgRec = mgr.get(fg.taskId);
      assert.ok(fgRec);
      assert.ok(!fgRec.isBackground);
      assert.equal(isSubstantiveProcess(fgRec), false);

      const bg = mgr.startBackgroundCommand({ command: 'node -e "console.log(2)"', cwd: tmp, bypassSandbox: true });
      assert.equal(bg.ok, true);
      assert.ok(bg.taskId);
      const bgRec = mgr.get(bg.taskId);
      assert.ok(bgRec);
      assert.equal(bgRec.isBackground, true);
      assert.equal(isSubstantiveProcess(bgRec), true);
      mgr.killAll(true);
    } finally {
      try { rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows child cwd lock */ }
    }
  });

  it('mergeConversationFile transitions CREATED -> DELETED, ignores READ on DELETED, and allows re-CREATED', () => {
    const map = new Map<string, any>();
    mergeConversationFile(map, 'dummy/hello.txt', { toolName: 'write_file', diffText: '+hi' });
    assert.equal(map.get('dummy/hello.txt').action, 'CREATED');
    mergeConversationFile(map, 'dummy/hello.txt', { toolName: 'delete_file' });
    assert.equal(map.get('dummy/hello.txt').action, 'DELETED');
    assert.equal(map.get('dummy/hello.txt').diffText, '+hi');
    mergeConversationFile(map, 'dummy/hello.txt', { toolName: 'read_file' });
    assert.equal(map.get('dummy/hello.txt').action, 'DELETED');
    mergeConversationFile(map, 'dummy/hello.txt', { toolName: 'write_file' });
    assert.equal(map.get('dummy/hello.txt').action, 'CREATED');
  });
});
