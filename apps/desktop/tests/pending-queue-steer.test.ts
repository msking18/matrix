import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { handleBusyScopeStart, RunQueueManager } from '../src/server/turns/runtime/run-queue.helper.ts';

describe('Pending Queued & Steered Message Editing / Deletion', () => {
  it('supports editing and deleting queued turns before shiftNext and rejects after consumption', () => {
    const q = new RunQueueManager();
    const res = handleBusyScopeStart({
      activeRunId: 'run-1',
      scopeKey: 'project:ws1:n1',
      input: { mode: 'project', nodeId: 'n1', prompt: 'original queued', concurrencyMode: 'queue' },
      prompt: 'original queued',
      runQueue: q,
    });
    assert.equal(res.status, 'QUEUED');
    assert.ok(res.queueItemId);

    assert.equal(q.updateQueued('project:ws1:n1', res.queueItemId!, 'updated queued'), true);
    const popped = q.shiftNext('project:ws1:n1');
    assert.equal(popped?.prompt, 'updated queued');

    // Already consumed: update/remove must return false.
    assert.equal(q.updateQueued('project:ws1:n1', res.queueItemId!, 'too late'), false);
    assert.equal(q.removeQueued('project:ws1:n1', res.queueItemId!), false);

    const res2 = handleBusyScopeStart({
      activeRunId: 'run-1',
      scopeKey: 'project:ws1:n1',
      input: { mode: 'project', nodeId: 'n1', prompt: 'delete me', concurrencyMode: 'queue' },
      prompt: 'delete me',
      runQueue: q,
    });
    assert.equal(q.removeQueued('project:ws1:n1', res2.queueItemId!), true);
    assert.equal(q.shiftNext('project:ws1:n1'), undefined);
  });

  it('supports editing, deleting, and unshifting unconsumed steer prompts', () => {
    const q = new RunQueueManager();
    const s1 = handleBusyScopeStart({
      activeRunId: 'run-2',
      scopeKey: 'project:ws1:n2',
      input: { mode: 'project', nodeId: 'n2', prompt: 'initial steer', concurrencyMode: 'steer' },
      prompt: 'initial steer',
      runQueue: q,
    });
    assert.equal(s1.status, 'STEERED');
    assert.ok(s1.queueItemId);

    assert.equal(q.updateSteer('run-2', s1.queueItemId!, 'edited steer'), true);
    const s2 = handleBusyScopeStart({
      activeRunId: 'run-2',
      scopeKey: 'project:ws1:n2',
      input: { mode: 'project', nodeId: 'n2', prompt: 'drop this steer', concurrencyMode: 'steer' },
      prompt: 'drop this steer',
      runQueue: q,
    });
    assert.equal(q.removeSteer('run-2', s2.queueItemId!), true);

    const drained = q.drainSteers('run-2');
    assert.deepEqual(drained, ['edited steer']);
    assert.equal(q.updateSteer('run-2', s1.queueItemId!, 'after drain'), false);

    // Unconsumed steers promoted to front of queue ahead of later queued items.
    q.enqueue('project:ws1:n2', { mode: 'project', nodeId: 'n2', prompt: 'later queued' });
    q.unshift('project:ws1:n2', { mode: 'project', nodeId: 'n2', prompt: 'promoted steer' });
    assert.equal(q.shiftNext('project:ws1:n2')?.prompt, 'promoted steer');
    assert.equal(q.shiftNext('project:ws1:n2')?.prompt, 'later queued');
  });
});
