/**
 * @fileoverview Tests for task system hardening: collision-safe `setTasks` ID remapping
 * across workspace nodes and quick chat conversations, user description context rendering,
 * and pre-exit `in_progress` task update nudge.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { applyMigrations, MatrixDatabase, WorkspaceTasksRepository } from '../../../packages/storage/src/index.ts';
import { QuickChatTasksStore } from '../src/server/registry/quick-chat-tasks-store.ts';
import { buildPreExitTaskUpdateNudge, formatTaskTurnContext } from '../src/server/turns/runtime/turn-tasks-sync.helper.ts';

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'mtx-tasks-hard-'));
  try { fn(dir); } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
}

describe('Task System Hardening (ID Collisions, Notes & Pre-Exit Nudge)', () => {
  it('remaps colliding task IDs across workspace nodes and within a single batch while preserving refs', () => {
    withTempDir((dir) => {
      const db = new MatrixDatabase(join(dir, 'project.db'));
      applyMigrations(db);
      try {
        const repo = new WorkspaceTasksRepository(db);
        const aTasks = repo.setTasks({
          projectId: 'p1',
          nodeId: 'node-alpha',
          tasks: [{ id: 't1', title: 'Alpha 1' }, { id: 't2', title: 'Alpha 2', parentTaskId: 't1', blockedBy: ['t1'] }],
        });
        assert.deepEqual(aTasks.map((t) => t.id), ['t1', 't2']);

        // Chat B reuses identical IDs t1/t2 (plus a duplicate t1 inside same batch)
        const bTasks = repo.setTasks({
          projectId: 'p1',
          nodeId: 'node-beta',
          tasks: [
            { id: 't1', title: 'Beta 1' },
            { id: 't2', title: 'Beta 2', parentTaskId: 't1', blockedBy: ['t1'] },
            { id: 't1', title: 'Beta 1 dup' },
          ],
        });
        assert.equal(bTasks.length, 3);
        const ids = new Set(bTasks.map((t) => t.id));
        assert.equal(ids.size, 3);
        assert.ok(!ids.has('t1') && !ids.has('t2'), 'colliding IDs should be namespaced');
        assert.equal(bTasks[1]!.parentTaskId, bTasks[0]!.id, 'parentTaskId should follow remapped ID');
        assert.deepEqual(bTasks[1]!.blockedBy, [bTasks[0]!.id], 'blockedBy should follow remapped ID');
      } finally {
        db.close();
      }
    });
  });

  it('remaps colliding task IDs across quick chat conversations', () => {
    withTempDir((dir) => {
      const db = new DatabaseSync(join(dir, 'global.db'));
      try {
        db.exec('CREATE TABLE quick_chat_conversations (id TEXT PRIMARY KEY);');
        db.prepare('INSERT INTO quick_chat_conversations (id) VALUES (?), (?)').run('conv-1111', 'conv-2222');
        const store = new QuickChatTasksStore(db);

        const c1 = store.setTasks('conv-1111', [{ id: 't1', title: 'First chat task' }]);
        assert.equal(c1[0]!.id, 't1');

        const c2 = store.setTasks('conv-2222', [{ id: 't1', title: 'Second chat task' }, { id: 't1', title: 'Dup task' }]);
        assert.equal(c2.length, 2);
        assert.notEqual(c2[0]!.id, 't1');
        assert.notEqual(c2[0]!.id, c2[1]!.id);
      } finally {
        db.close();
      }
    });
  });

  it('formats user task descriptions in turn context and builds pre-exit nudge only for in_progress tasks', () => {
    const ctx = formatTaskTurnContext([
      { id: 't1', title: 'Fix auth', description: 'Keep backward compatibility with legacy tokens', status: 'in_progress' },
      { id: 't2', title: 'Write tests', status: 'completed' },
    ]);
    assert.match(ctx, /Keep backward compatibility with legacy tokens/);

    assert.equal(buildPreExitTaskUpdateNudge([{ id: 't1', title: 'Done', status: 'completed' }, { id: 't2', title: 'Wait', status: 'pending' }]), null);
    const nudge = buildPreExitTaskUpdateNudge([{ id: 't1', title: 'Fix auth', status: 'in_progress' }]);
    assert.ok(nudge);
    assert.match(nudge, /<system_reminder>[\s\S]*\[id:t1\] Fix auth[\s\S]*update_task[\s\S]*<\/system_reminder>/);
  });
});
