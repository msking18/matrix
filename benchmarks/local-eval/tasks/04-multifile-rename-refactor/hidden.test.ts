import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { TaskService } from './src/index.ts';

describe('04-multifile-rename-refactor hidden', () => {
  it('uses assignee on TaskItem, supports legacy owner input, and exposes listByAssignee', () => {
    const svc = new TaskService();
    const t1 = svc.createTask({ title: 'First', assignee: 'alice' } as never);
    const t2 = svc.createTask({ title: 'Legacy', owner: 'bob' } as never);
    const t3 = svc.createTask({ title: 'Both', assignee: 'alice', owner: 'bob' } as never);

    assert.equal((t1 as unknown as Record<string, unknown>).assignee, 'alice');
    assert.equal('owner' in (t1 as unknown as Record<string, unknown>), false);
    assert.equal((t2 as unknown as Record<string, unknown>).assignee, 'bob');
    assert.equal((t3 as unknown as Record<string, unknown>).assignee, 'alice');

    const aliceTasks = (svc as unknown as { listByAssignee(n: string): unknown[] }).listByAssignee('alice');
    assert.equal(aliceTasks.length, 2);
    const bobTasks = (svc as unknown as { listByAssignee(n: string): unknown[] }).listByAssignee('bob');
    assert.equal(bobTasks.length, 1);
  });
});
