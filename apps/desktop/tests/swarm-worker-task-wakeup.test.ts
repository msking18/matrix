/**
 * @fileoverview Verifies that SwarmWorkerRunner auto-completes its assigned task
 * and emits `task.updated` so downstream WAITING workers wake automatically.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { LLMChatRequest } from '../../../packages/shared-types/src/index.ts';
import { createSwarmTestHarness, waitUntil } from './swarm-orchestrator-fixtures.ts';

test('SwarmWorkerRunner auto-completes assigned task and wakes downstream blocked worker', async () => {
  const executed: string[] = [];
  const h = createSwarmTestHarness({
    workspaceId: 'ws-auto',
    handler: async function* (req: LLMChatRequest) {
      const sys = req.messages[0]?.content ?? '';
      if (sys.includes('alpha')) executed.push('alpha');
      if (sys.includes('beta')) executed.push('beta');
      yield { type: 'text', text: sys.includes('alpha') ? 'Alpha finished module cleanly.' : 'Beta reviewed module.' };
    },
  });

  try {
    h.tasksRepo.createTask({ id: 't-a', projectId: 'test-project', title: 'Implement module', status: 'pending' });
    h.tasksRepo.createTask({ id: 't-b', projectId: 'test-project', title: 'Review module', status: 'pending', blockedBy: ['t-a'] });

    const sw = await h.orchestrator.spawnSwarm({
      projectId: 'test-project',
      title: 'Auto Wakeup Pipeline',
      workers: [
        { id: 'w-a', name: 'alpha', role: 'coder', taskId: 't-a', systemPrompt: 'You are alpha' },
        { id: 'w-b', name: 'beta', role: 'reviewer', taskId: 't-b', systemPrompt: 'You are beta' },
      ],
    });

    await waitUntil(() => h.swarmRepo.getSession(sw.session.id)?.status === 'COMPLETED', 4000);

    assert.equal(h.tasksRepo.getTaskById('t-a')?.status, 'completed');
    assert.match(h.tasksRepo.getTaskById('t-a')?.resultSummary ?? '', /Alpha finished module/);
    assert.equal(h.tasksRepo.getTaskById('t-b')?.status, 'completed');
    assert.equal(h.swarmRepo.getWorker('w-a')?.status, 'COMPLETED');
    assert.equal(h.swarmRepo.getWorker('w-b')?.status, 'COMPLETED');
    assert.deepEqual(executed, ['alpha', 'beta']);

    const evts = h.eventBus.recent(50, ['task.updated']);
    assert.ok(evts.some((e) => e.payload?.taskId === 't-a' && e.payload?.status === 'completed' && e.workspaceId === 'ws-auto'));
  } finally {
    h.orchestrator.dispose();
  }
});
