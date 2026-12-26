/**
 * @fileoverview TDD unit tests for SwarmOrchestrator covering reactive wakeup,
 * task dependencies, USD/token budgets, hardware admission, revert, conflict resolution, and mailbox cleanup.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { LLMChatRequest } from '../../../packages/shared-types/src/index.ts';
import { executeAgentTool, type ToolExecContext } from '../src/server/turns/tools/agent-tools-executor.ts';
import { createSwarmTestHarness, initTempGitRepo, rmSafe, waitMs, waitUntil, worktreeWriteTool } from './swarm-orchestrator-fixtures.ts';

test('1. Reactive zero-token WAITING wakeup on #4 task dependency & <turn_context> task updates', async () => {
  const seenB: LLMChatRequest[] = [];
  const h = createSwarmTestHarness({
    handler: async function* (req: LLMChatRequest) {
      if (req.messages[0]?.content.includes('worker-b')) { seenB.push(JSON.parse(JSON.stringify(req))); yield { type: 'text', text: 'B done' }; }
      else { yield { type: 'text', text: 'A done' }; }
    },
  });
  h.tasksRepo.createTask({ id: 't-ext', projectId: 'test-project', title: 'External Gate', status: 'in_progress' });
  h.tasksRepo.createTask({ id: 't-1', projectId: 'test-project', title: 'Task 1', status: 'in_progress', ownerId: 'worker-a' });
  h.tasksRepo.createTask({ id: 't-2', projectId: 'test-project', title: 'Task 2', status: 'pending', ownerId: 'worker-b', blockedBy: ['t-1', 't-ext'] });
  const sw = await h.orchestrator.spawnSwarm({
    projectId: 'test-project', title: 'Dependency Swarm',
    workers: [{ id: 'worker-a', name: 'worker-a', role: 'coder', taskId: 't-1' }, { id: 'worker-b', name: 'worker-b', role: 'coder', taskId: 't-2' }],
  });
  await waitUntil(() => h.swarmRepo.getWorker('worker-b')?.status === 'WAITING');
  h.orchestrator.pauseWorker(sw.session.id, 'worker-b');
  h.orchestrator.resumeWorker(sw.session.id, 'worker-b');
  await waitMs(30);
  assert.equal(seenB.length, 0, 'resuming while still blocked must not launch LLM');
  h.tasksRepo.updateTask('t-ext', { status: 'completed' });
  h.eventBus.publish({ topic: 'task.updated', source: 'test', payload: { taskId: 't-ext', status: 'completed' } });
  await waitUntil(() => h.swarmRepo.getWorker('worker-b')?.status === 'COMPLETED');
  assert.ok(seenB[0]?.messages.some((m) => m.content.includes('<turn_context>') && m.content.includes('Task Updates')));
  h.orchestrator.dispose();
});

test('2. Reactive wakeup on IPC/human message preserves byte-stable messages[0] and ignores unrelated task.updated', async () => {
  const seen: LLMChatRequest[] = [];
  let step = 0;
  const h = createSwarmTestHarness({
    handler: async function* (req: LLMChatRequest) {
      seen.push(JSON.parse(JSON.stringify(req)));
      if (++step === 1) yield { type: 'tool_call', toolCall: { id: 'c1', name: 'wait_for_message', arguments: { reason: 'Waiting' } } };
      else yield { type: 'text', text: 'Resumed with context and finished.' };
    },
  });
  const sw = await h.orchestrator.spawnSwarm({
    projectId: 'test-project', title: 'Human Swarm',
    workers: [{ id: 'worker-h', name: 'helper', role: 'coder', taskPrompt: 'Initial prompt', systemPrompt: 'Fixed sys' }],
  });
  await waitUntil(() => h.swarmRepo.getWorker('worker-h')?.status === 'WAITING');
  h.eventBus.publish({ topic: 'task.updated', source: 'test', payload: { taskId: 'unrelated' } });
  await waitMs(30);
  assert.equal(h.swarmRepo.getWorker('worker-h')?.status, 'WAITING');
  const sendRes = await h.orchestrator.sendHumanMessage(sw.session.id, 'helper', 'Please proceed with option B');
  assert.deepEqual(sendRes, { ok: true, wokeWorker: true });
  await waitUntil(() => h.swarmRepo.getWorker('worker-h')?.status === 'COMPLETED');
  assert.equal(seen[0].messages[0].content, 'Fixed sys');
  assert.equal(seen[0].messages[0].content, seen[1].messages[0].content);
  assert.ok(seen[1].messages.some((m) => m.content.includes('<turn_context>') && m.content.includes('option B')));
  h.orchestrator.dispose();
});

test('3. Budget cap enforcement (budgetUsd via @matrix/metering) halts and persists worker spend', async () => {
  const h = createSwarmTestHarness({
    handler: async function* () {
      yield { type: 'usage', usage: { requestedModelId: 'claude-sonnet-4', resolvedModelId: 'claude-sonnet-4', inputTokens: 10_000, outputTokens: 2_000, cachedReadTokens: 0, cachedWriteTokens: 0, reasoningTokens: 0, totalTokens: 12_000, exactCostUsd: 0, latencyMs: 1, timeToFirstTokenMs: 1, wasProviderSwapped: false } };
      yield { type: 'text', text: 'Step done' };
    },
  });
  const sw = await h.orchestrator.spawnSwarm({
    projectId: 'test-project', title: 'USD Budget Swarm', budgetUsd: 0.05,
    workers: [{ id: 'w1', name: 'w1', role: 'coder', modelId: 'claude-sonnet-4', provider: 'anthropic' }, { id: 'w2', name: 'w2', role: 'coder' }],
  });
  await waitUntil(() => h.swarmRepo.getSession(sw.session.id)?.status === 'ABORTED');
  const session = h.swarmRepo.getSession(sw.session.id)!;
  const w1 = h.swarmRepo.getWorker('w1')!;
  assert.equal(session.status, 'ABORTED'); assert.ok(session.spentUsd >= 0.05);
  assert.equal(w1.status, 'ABORTED'); assert.ok(w1.totalTokens >= 12_000 && w1.costUsd >= 0.05);
  h.orchestrator.dispose();
});

test('4. HardwareGuard concurrency throttle & SpawnWorkerInput isLocalModel forwarding', async () => {
  const h = createSwarmTestHarness();
  const noVram = { ramUsedMb: 4000, ramTotalMb: 10000, cpuUtilizationPct: 10, activeLocalModelCount: 0, gpus: [], collectedAt: new Date().toISOString() };
  const sw = await h.orchestrator.spawnSwarm({
    projectId: 'test-project', title: 'Throttled Swarm', maxConcurrentWorkers: 1,
    workers: [{ id: 'w-1', name: 'w-1', role: 'coder', isLocalModel: true, modelId: 'llama3:8b' }, { id: 'w-2', name: 'w-2', role: 'coder' }],
    hardwareSnapshot: noVram,
  });
  assert.ok(h.swarmRepo.listWorkers(sw.session.id).every((w) => w.status === 'QUEUED'));
  await h.orchestrator.dispatchPendingWorkers(sw.session.id, { ...noVram, gpus: [{ index: 0, name: 'RTX', vramUsedMb: 1000, vramTotalMb: 24000 }] });
  await waitUntil(() => h.swarmRepo.listWorkers(sw.session.id).some((w) => w.status === 'COMPLETED'));
  assert.ok(h.swarmRepo.listWorkers(sw.session.id).some((w) => w.status === 'COMPLETED' || w.status === 'RUNNING'));
  h.orchestrator.dispose();
});

test('5. Validation, pause/resume/cancel, and revertWorker restores files and marks provRepo REVERTED', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'swarm-revert-'));
  writeFileSync(join(ws, 'app.ts'), 'const v = 1;\n', 'utf8');
  let step = 0;
  try {
    const h = createSwarmTestHarness({
      workspaceDir: ws,
      executeTool: (ctx, call) => executeAgentTool(ctx as ToolExecContext, call),
      handler: async function* () {
        if (++step === 1) yield { type: 'tool_call', toolCall: { id: 'w1', name: 'write_file', arguments: { filePath: 'app.ts', content: 'const v = 2;\n' } } };
        else yield { type: 'text', text: 'Edited app.ts' };
      },
    });
    const sw = await h.orchestrator.spawnSwarm({ projectId: 'test-project', title: 'Revert Swarm', workers: [{ id: 'w-rev', name: 'w-rev', role: 'coder' }] });
    await waitUntil(() => h.swarmRepo.getWorker('w-rev')?.status === 'COMPLETED');
    assert.equal(readFileSync(join(ws, 'app.ts'), 'utf8'), 'const v = 2;\n');
    assert.deepEqual(h.swarmRepo.getWorker('w-rev')?.editedFiles, ['app.ts']);
    assert.equal(h.orchestrator.pauseWorker('wrong', 'w-rev').ok || h.orchestrator.resumeWorker('wrong', 'w-rev').ok || (await h.orchestrator.cancelWorker('wrong', 'w-rev')).ok, false);
    const rev = await h.orchestrator.revertWorker(sw.session.id, 'w-rev');
    assert.equal(rev.ok, true); assert.ok(rev.restoredFiles.includes('app.ts'));
    assert.equal(readFileSync(join(ws, 'app.ts'), 'utf8'), 'const v = 1;\n');
    const spans = h.provRepo.listProjectSpans('test-project').filter((s) => s.conversationNodeId === 'w-rev');
    assert.ok(spans.length > 0 && spans.every((s) => s.status === 'REVERTED'));
    h.orchestrator.dispose();
  } finally { rmSafe(ws); }
});

test('6. resolveConflict({ strategy: "agent" }) resolves worktree conflict and cleans up', async () => {
  const repo = initTempGitRepo();
  let mode: 'conflict' | 'noop' | 'resolve' = 'conflict';
  try {
    const h = createSwarmTestHarness({
      workspaceDir: repo, executeTool: worktreeWriteTool,
      handler: async function* (req: LLMChatRequest) {
        if (mode === 'noop' || req.messages.some((m) => m.role === 'tool')) { yield { type: 'text', text: 'done' }; return; }
        const content = mode === 'conflict'
          ? (req.messages[0]?.content.includes('wa') ? 'export const value = 10;\nexport const tail = 2;\n' : 'export const value = 20;\nexport const tail = 2;\n')
          : 'export const value = 30;\nexport const tail = 2;\n';
        yield { type: 'tool_call', toolCall: { id: 'ed1', name: 'write_file', arguments: { filePath: 'shared.ts', content } } };
      },
    });
    const sw = await h.orchestrator.spawnSwarm({
      projectId: 'test-project', title: 'Conflict Swarm', isolationMode: 'worktree',
      workers: [{ id: 'wa', name: 'wa', role: 'coder' }, { id: 'wb', name: 'wb', role: 'coder' }],
    });
    await waitUntil(() => h.swarmRepo.getSession(sw.session.id)?.status === 'CONFLICT');
    const waWt = h.swarmRepo.getWorker('wa')?.worktreePath;
    assert.ok(waWt && existsSync(waWt));
    mode = 'noop';
    assert.equal((await h.orchestrator.resolveConflict(sw.session.id, { strategy: 'agent' })).session.status, 'CONFLICT');
    mode = 'resolve';
    const resolved = await h.orchestrator.resolveConflict(sw.session.id, { strategy: 'agent', instructions: 'Combine to 30' });
    assert.equal(resolved.session.status, 'COMPLETED');
    assert.ok(readFileSync(join(repo, 'shared.ts'), 'utf8').includes('value = 30'));
    assert.ok(!existsSync(waWt));
    assert.ok(h.eventBus.recent(20, ['swarm.completed']).length > 0);
    h.orchestrator.dispose();
  } finally { rmSafe(repo); }
});

test('7. Mailbox drains queued messages on dispatch and unregisters listeners on worker exit', async () => {
  const seen: LLMChatRequest[] = [];
  let unregCalls = 0;
  const h = createSwarmTestHarness({ handler: async function* (req: LLMChatRequest) { seen.push(JSON.parse(JSON.stringify(req))); yield { type: 'text', text: 'ok' }; } });
  const origReg = h.mailbox.registerRecipient.bind(h.mailbox);
  h.mailbox.registerRecipient = (k, cb) => { const u = origReg(k, cb); return () => { unregCalls++; u(); }; };
  h.mailbox.send({ projectId: 'test-project', swarmId: 'sw-mb', fromAgentId: 'coordinator', fromName: 'coordinator', to: '@w-mb', kind: 'status', summary: 'Pre-dispatch note' });
  await h.orchestrator.spawnSwarm({ id: 'sw-mb', projectId: 'test-project', title: 'Mailbox Swarm', workers: [{ id: 'w-mb', name: 'w-mb', role: 'coder' }] });
  await waitUntil(() => h.swarmRepo.getWorker('w-mb')?.status === 'COMPLETED');
  assert.ok(seen[0]?.messages.some((m) => m.content.includes('Pre-dispatch note')));
  assert.equal(h.mailbox.getInbox('@w-mb').length, 0);
  assert.ok(unregCalls >= 2);
  h.orchestrator.dispose();
});

test('8. cancelSwarm & manual resolveConflict DB fallback clean up worktrees', async () => {
  const repo = initTempGitRepo();
  try {
    const h = createSwarmTestHarness({
      workspaceDir: repo,
      handler: async function* () { yield { type: 'tool_call', toolCall: { id: 'y1', name: 'wait_for_message', arguments: {} } }; },
    });
    const sw1 = await h.orchestrator.spawnSwarm({ projectId: 'test-project', title: 'Cancel WT', isolationMode: 'worktree', workers: [{ id: 'wc1', name: 'wc1', role: 'coder' }] });
    await waitUntil(() => Boolean(h.swarmRepo.getWorker('wc1')?.worktreePath));
    const wt1 = h.swarmRepo.getWorker('wc1')!.worktreePath!;
    assert.ok(existsSync(wt1));
    await h.orchestrator.cancelSwarm(sw1.session.id);
    assert.ok(!existsSync(wt1));
    const wt2 = await h.worktreeCoordinator.provisionWorkerWorktree({ workspaceDir: repo, swarmId: 'sw-db', workerId: 'wdb', workerName: 'wdb' });
    h.swarmRepo.createSession({ id: 'sw-db', projectId: 'test-project', title: 'DB Fallback', status: 'CONFLICT', isolationMode: 'worktree' });
    h.swarmRepo.createWorker({ id: 'wdb', swarmId: 'sw-db', name: 'wdb', role: 'coder', status: 'COMPLETED', isolationMode: 'worktree', worktreePath: wt2.worktreePath, vcsBranch: wt2.branch });
    assert.equal((await h.orchestrator.resolveConflict('sw-db', { strategy: 'manual' })).session.status, 'COMPLETED');
    assert.ok(!existsSync(wt2.worktreePath));
    h.orchestrator.dispose();
  } finally { rmSafe(repo); }
});
