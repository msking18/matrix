/**
 * @fileoverview TDD tests for Swarm Architect Review fixes: reactive task.updated,
 * worker update_task scope, AbortSignal cancellation, adapter fail-closed, non-git fail-fast, and workspaceId events.
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import test from 'node:test';
import type { LLMChatRequest, ProviderId } from '../../../packages/shared-types/src/index.ts';
import { executeAgentTool, type ToolExecContext } from '../src/server/turns/tools/agent-tools-executor.ts';
import { createMockAdapter, createSwarmTestHarness, initTempGitRepo, rmSafe, waitMs, waitUntil, worktreeWriteTool } from './swarm-orchestrator-fixtures.ts';

test('F1a: task.updated filters projectId/workspaceId, handles {task:{id}} & set_tasks, and wakes in_progress unblocked tasks', async () => {
  const seen: string[] = [];
  const h = createSwarmTestHarness({
    workspaceId: 'ws-1',
    handler: async function* (req: LLMChatRequest) {
      if (req.messages[0]?.content.includes('w-wait')) seen.push('w-wait');
      yield { type: 'text', text: 'done' };
    },
  });
  h.tasksRepo.createTask({ id: 'blk-1', projectId: 'test-project', title: 'Blocker', status: 'in_progress' });
  h.tasksRepo.createTask({ id: 'wrk-1', projectId: 'test-project', title: 'Blocked Task', status: 'in_progress', blockedBy: ['blk-1'] });
  await h.orchestrator.spawnSwarm({
    projectId: 'test-project', title: 'Task Wakeup',
    workers: [{ id: 'w-wait', name: 'w-wait', role: 'coder', taskId: 'wrk-1' }],
  });
  await waitUntil(() => h.swarmRepo.getWorker('w-wait')?.status === 'WAITING');
  h.tasksRepo.updateTask('blk-1', { status: 'completed' });

  h.eventBus.publish({ topic: 'task.updated', source: 'test', workspaceId: 'ws-other', payload: { projectId: 'test-project', task: { id: 'blk-1' } } });
  h.eventBus.publish({ topic: 'task.updated', source: 'test', workspaceId: 'ws-1', payload: { projectId: 'other-proj', task: { id: 'blk-1' } } });
  await waitMs(30);
  assert.equal(h.swarmRepo.getWorker('w-wait')?.status, 'WAITING');

  h.eventBus.publish({ topic: 'task.updated', source: 'test', workspaceId: 'ws-1', payload: { projectId: 'test-project', action: 'update_task', task: { id: 'blk-1' } } });
  await waitUntil(() => h.swarmRepo.getWorker('w-wait')?.status === 'COMPLETED');
  assert.deepEqual(seen, ['w-wait']);

  h.tasksRepo.createTask({ id: 'blk-2', projectId: 'test-project', title: 'Blocker 2', status: 'pending' });
  h.tasksRepo.createTask({ id: 'wrk-2', projectId: 'test-project', title: 'Blocked Task 2', status: 'pending', blockedBy: ['blk-2'] });
  await h.orchestrator.spawnSwarm({
    projectId: 'test-project', title: 'Set Tasks Wakeup',
    workers: [{ id: 'w-set', name: 'w-set', role: 'coder', taskId: 'wrk-2' }],
  });
  await waitUntil(() => h.swarmRepo.getWorker('w-set')?.status === 'WAITING');
  h.tasksRepo.updateTask('blk-2', { status: 'skipped' });
  h.eventBus.publish({ topic: 'task.updated', source: 'test', workspaceId: 'ws-1', payload: { projectId: 'test-project', action: 'set_tasks', tasks: [] } });
  await waitUntil(() => h.swarmRepo.getWorker('w-set')?.status === 'COMPLETED');
  h.orchestrator.dispose();
});

test('F1b: swarm worker update_task allows owned tasks and swarmParentNodeId tasks, rejects foreign node tasks', async () => {
  const h = createSwarmTestHarness({
    executeTool: (ctx, call) => executeAgentTool(ctx as ToolExecContext, call),
    handler: async function* (req: LLMChatRequest) {
      const hasTool = req.messages.filter((m) => m.role === 'tool').length;
      if (hasTool === 0) yield { type: 'tool_call', toolCall: { id: 'u1', name: 'update_task', arguments: { taskId: 't-owned', status: 'completed' } } };
      else if (hasTool === 1) yield { type: 'tool_call', toolCall: { id: 'u2', name: 'update_task', arguments: { taskId: 't-parent', status: 'completed' } } };
      else yield { type: 'text', text: 'updated' };
    },
  });
  h.tasksRepo.createTask({ id: 't-owned', projectId: 'test-project', nodeId: 'other-node', title: 'Owned', ownerId: '@worker-up' });
  h.tasksRepo.createTask({ id: 't-parent', projectId: 'test-project', nodeId: 'parent-1', title: 'Parent', ownerId: 'coord' });
  h.tasksRepo.createTask({ id: 't-foreign', projectId: 'test-project', nodeId: 'foreign-1', title: 'Foreign', ownerId: 'someone' });

  await h.orchestrator.spawnSwarm({
    projectId: 'test-project', parentNodeId: 'parent-1', title: 'Update Task Swarm',
    workers: [{ id: 'w-up', name: 'worker-up', role: 'coder' }],
  });
  await waitUntil(() => h.swarmRepo.getWorker('w-up')?.status === 'COMPLETED');
  assert.equal(h.tasksRepo.getTaskById('t-owned')?.status, 'completed');
  assert.equal(h.tasksRepo.getTaskById('t-parent')?.status, 'completed');

  const workerCtx: ToolExecContext = {
    mode: 'project', projectId: 'test-project', nodeId: 'w-up', agentId: 'w-up', agentName: 'worker-up',
    swarmId: 'sw-x', swarmParentNodeId: 'parent-1', tasksRepo: h.tasksRepo,
  };
  await assert.rejects(
    () => executeAgentTool(workerCtx, { id: 'u3', name: 'update_task', arguments: { taskId: 't-foreign', status: 'completed' } }),
    /another conversation node/i,
  );
  h.orchestrator.dispose();
});

test('F2a: missing LLM adapter fails worker explicitly without synthetic completion', async () => {
  const h = createSwarmTestHarness({ resolveAdapter: null });
  const sw = await h.orchestrator.spawnSwarm({
    projectId: 'test-project', title: 'No Adapter Swarm',
    workers: [{ id: 'w-no-adp', name: 'w-no-adp', role: 'coder' }],
  });
  await waitUntil(() => h.swarmRepo.getSession(sw.session.id)?.status === 'FAILED');
  const w = h.swarmRepo.getWorker('w-no-adp');
  assert.equal(w?.status, 'FAILED');
  assert.equal(w?.error, 'No LLM adapter available for swarm worker');
  h.orchestrator.dispose();
});

test('F2b: cancelSwarm aborts worker AbortSignal and awaits active worker loops before worktree cleanup', async () => {
  const repo = initTempGitRepo('swarm-abort-race-');
  const events: string[] = [];
  let seenSignal: AbortSignal | undefined;
  try {
    const h = createSwarmTestHarness({
      workspaceDir: repo,
      handler: async function* (_req: LLMChatRequest, signal?: AbortSignal) {
        seenSignal = signal;
        await new Promise<void>((resolve) => {
          if (signal?.aborted) return resolve();
          signal?.addEventListener('abort', () => setTimeout(() => { events.push('loop-exited'); resolve(); }, 40), { once: true });
        });
        yield { type: 'text', text: 'aborted' };
      },
    });
    const origCleanup = h.worktreeCoordinator.cleanupWorktrees.bind(h.worktreeCoordinator);
    h.worktreeCoordinator.cleanupWorktrees = async (p) => { events.push('cleanup'); return origCleanup(p); };

    const sw = await h.orchestrator.spawnSwarm({
      projectId: 'test-project', title: 'Abort Race', isolationMode: 'worktree',
      workers: [{ id: 'w-sig', name: 'w-sig', role: 'coder' }],
    });
    await waitUntil(() => Boolean(seenSignal));
    assert.equal(seenSignal?.aborted, false);
    await h.orchestrator.cancelSwarm(sw.session.id);
    assert.equal(seenSignal?.aborted, true);
    assert.deepEqual(events, ['loop-exited', 'cleanup']);
    h.orchestrator.dispose();
  } finally { rmSafe(repo); }
});

test('F2c: defaultProvider/defaultModelId default to gemini/gemini-2.5-flash and propagate into workers & conflict pass', async () => {
  const calls: Array<{ provider: ProviderId; modelId: string }> = [];
  const repo = initTempGitRepo('swarm-defaults-');
  let conflictMode = true;
  try {
    const h = createSwarmTestHarness({
      workspaceDir: repo,
      executeTool: worktreeWriteTool,
      resolveAdapter: async (provider) => {
        const adapter = createMockAdapter(async function* (req: LLMChatRequest) {
          calls.push({ provider, modelId: req.modelId });
          if (req.messages.some((m) => m.role === 'tool')) { yield { type: 'text', text: 'ok' }; return; }
          const val = conflictMode ? (req.messages[0]?.content.includes('da') ? '1' : '2') : '3';
          yield { type: 'tool_call', toolCall: { id: 'ed', name: 'write_file', arguments: { filePath: 'shared.ts', content: `export const value = ${val};\n` } } };
        }, provider);
        return { adapter, apiKeyId: 'k' };
      },
    });
    await h.orchestrator.spawnSwarm({
      projectId: 'test-project', title: 'Default Gemini',
      workers: [{ id: 'w-def', name: 'w-def', role: 'coder' }],
    });
    await waitUntil(() => h.swarmRepo.getWorker('w-def')?.status === 'COMPLETED');
    assert.deepEqual(calls[0], { provider: 'gemini', modelId: 'gemini-2.5-flash' });

    calls.length = 0;
    const sw = await h.orchestrator.spawnSwarm({
      projectId: 'test-project', title: 'Custom Default', isolationMode: 'worktree',
      defaultProvider: 'openai', defaultModelId: 'gpt-4.1',
      workers: [{ id: 'da', name: 'da', role: 'coder' }, { id: 'db', name: 'db', role: 'coder' }],
    });
    await waitUntil(() => h.swarmRepo.getSession(sw.session.id)?.status === 'CONFLICT');
    assert.ok(calls.length >= 2 && calls.every((c) => c.provider === 'openai' && c.modelId === 'gpt-4.1'));

    calls.length = 0;
    conflictMode = false;
    const resolved = await h.orchestrator.resolveConflict(sw.session.id, { strategy: 'agent' });
    assert.equal(resolved.session.status, 'COMPLETED');
    assert.ok(calls.length >= 1 && calls[0]!.provider === 'openai' && calls[0]!.modelId === 'gpt-4.1');
    h.orchestrator.dispose();
  } finally { rmSafe(repo); }
});

test('F4: non-git worktree fails fast with 0 DB rows and all swarm.* events carry workspaceId', async () => {
  const nonGit = mkdtempSync(tmpdir() + '/swarm-nongit-');
  try {
    const h = createSwarmTestHarness({ workspaceDir: nonGit, workspaceId: 'ws-f4' });
    await assert.rejects(() => h.orchestrator.spawnSwarm({ projectId: 'test-project', title: 'Bad WT', isolationMode: 'worktree', workers: [{ name: 'w', role: 'coder' }] }), /Workspace is not a Git repository/);
    await assert.rejects(() => h.orchestrator.spawnSwarm({ projectId: 'test-project', title: 'Bad Worker WT', isolationMode: 'shared', workers: [{ name: 'w', role: 'coder', isolationMode: 'worktree' }] }), /Workspace is not a Git repository/);
    await assert.rejects(
      () => h.orchestrator.spawnSwarm({ projectId: 'test-project', title: 'Empty', workers: [] }),
      /at least one worker/i,
    );
    assert.equal(h.swarmRepo.listSessions('test-project').length, 0);

    const sw = await h.orchestrator.spawnSwarm({
      projectId: 'test-project', title: 'Shared Events', workers: [{ id: 'w-ev', name: 'w-ev', role: 'coder' }],
    });
    await waitUntil(() => h.swarmRepo.getSession(sw.session.id)?.status === 'COMPLETED');
    const swarmEvts = h.eventBus.recent(50, ['swarm.*']);
    assert.ok(swarmEvts.length >= 3);
    assert.ok(swarmEvts.every((e) => e.workspaceId === 'ws-f4'));
    h.orchestrator.dispose();
  } finally { rmSafe(nonGit); }
});
