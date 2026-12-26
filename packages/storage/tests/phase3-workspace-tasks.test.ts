/**
 * @fileoverview TDD tests for Phase 3 SQLite Task Graph Storage
 * (`workspace_tasks`, `task_dependencies`, `WorkspaceTasksRepository`, & `QuickChatTasksStore`).
 */
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { applyMigrations, MatrixDatabase, WorkspaceTasksRepository } from '../src/index.ts';
import { QuickChatStore } from '../../../apps/desktop/src/server/registry/quick-chat-store.ts';

function openRepo(): { db: MatrixDatabase; repo: WorkspaceTasksRepository } {
  const db = new MatrixDatabase(':memory:');
  applyMigrations(db);
  return { db, repo: new WorkspaceTasksRepository(db) };
}

test('1. workspace_tasks + task_dependencies schema, setTasks, & CRUD', () => {
  const { db, repo } = openRepo();
  try {
    const tables = (db.raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>).map((r) => r.name);
    const indexes = (db.raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as Array<{ name: string }>).map((r) => r.name);
    assert.ok(tables.includes('workspace_tasks') && tables.includes('task_dependencies'));
    assert.ok(indexes.some((n) => n.includes('workspace_tasks')) && indexes.some((n) => n.includes('task_dependencies')));

    const first = repo.setTasks({
      projectId: 'p1', nodeId: 'n1',
      tasks: [
        { id: 't1', title: 'Design schema', status: 'completed', ownerKind: 'node', ownerId: 'n1' },
        { id: 't2', parentTaskId: 't1', title: 'Write repo', blockedBy: ['t1'], ownerKind: 'subagent', ownerId: 'sub-1' },
      ],
    });
    assert.equal(first.length, 2);
    assert.equal(first[0]?.title, 'Design schema');
    assert.equal(first[1]?.parentTaskId, 't1');
    assert.deepEqual(first[1]?.blockedBy, ['t1']);
    assert.equal(first[1]?.ownerKind, 'subagent');

    // Replace existing tasks for (p1, n1) and verify CRUD operations
    const replaced = repo.setTasks({ projectId: 'p1', nodeId: 'n1', tasks: [{ id: 'a', title: 'Alpha' }, { id: 'b', title: 'Beta' }] });
    assert.deepEqual(replaced.map((t) => t.id), ['a', 'b']);
    const c = repo.createTask({ id: 'c', projectId: 'p1', nodeId: 'n1', title: 'Gamma', blockedBy: ['a'] });
    assert.equal(c.sortOrder, 2);
    const updated = repo.updateTask('c', { title: 'Gamma v2', status: 'in_progress' });
    assert.equal(updated.title, 'Gamma v2');
    assert.equal(repo.getTaskById('c')?.status, 'in_progress');
    const reordered = repo.reorderTasks('p1', 'n1', ['c', 'b', 'a']);
    assert.deepEqual(reordered.map((t) => t.id), ['c', 'b', 'a']);
    assert.equal(repo.deleteTask('b'), true);
    assert.equal(repo.getTaskById('b'), null);
  } finally { db.close(); }
});

test('2. isReady calculation and atomic cycle rejection rollback', () => {
  const { db, repo } = openRepo();
  try {
    repo.setTasks({
      projectId: 'p1', nodeId: 'n1',
      tasks: [
        { id: 'done', title: 'Done', status: 'completed' },
        { id: 'skip', title: 'Skipped', status: 'skipped' },
        { id: 'pend', title: 'Pending', status: 'pending' },
        { id: 'ready', title: 'Ready', status: 'pending', blockedBy: ['done', 'skip'] },
        { id: 'wait', title: 'Waiting', status: 'pending', blockedBy: ['done', 'pend'] },
        { id: 'active', title: 'Active', status: 'in_progress', blockedBy: ['done'] },
      ],
    });
    const byId = new Map(repo.listTasks({ projectId: 'p1', nodeId: 'n1' }).map((t) => [t.id, t]));
    assert.equal(byId.get('ready')?.isReady, true);
    assert.equal(byId.get('wait')?.isReady, false);
    assert.equal(byId.get('active')?.isReady, false);
    assert.equal(byId.get('done')?.isReady, false);

    // Self-dependency and multi-hop cycle must throw & roll back atomically
    assert.throws(() => repo.setTasks({
      projectId: 'p1', nodeId: 'n1',
      tasks: [{ id: 'self', title: 'Self', blockedBy: ['self'] }],
    }), /cycle/i);
    assert.throws(() => repo.setTasks({
      projectId: 'p1', nodeId: 'n1',
      tasks: [{ id: 'x', title: 'X', blockedBy: ['y'] }, { id: 'y', title: 'Y', blockedBy: ['x'] }],
    }), /cycle/i);
    assert.throws(() => repo.updateTask('pend', { blockedBy: ['wait'] }), /cycle/i);
    // Original 6 tasks are completely preserved after failed atomic rollbacks
    assert.equal(repo.listTasks({ projectId: 'p1', nodeId: 'n1' }).length, 6);
  } finally { db.close(); }
});

test('3. reconcileDanglingInProgress transitions active tasks cleanly', () => {
  const { db, repo } = openRepo();
  try {
    repo.setTasks({
      projectId: 'p1', nodeId: 'n1',
      tasks: [
        { id: 't1', title: 'Run 1', status: 'in_progress' },
        { id: 't2', title: 'Run 2', status: 'in_progress' },
        { id: 't3', title: 'Done', status: 'completed' },
      ],
    });
    repo.createTask({ id: 'other', projectId: 'p1', nodeId: 'n2', title: 'Other node', status: 'in_progress' });

    const reconciled = repo.reconcileDanglingInProgress('p1', 'n1');
    assert.equal(reconciled.length, 2);
    assert.ok(reconciled.every((t) => t.status === 'pending' && t.completedAt === null));
    assert.equal(repo.getTaskById('other')?.status, 'in_progress');

    repo.updateTask('t1', { status: 'in_progress' });
    const failed = repo.reconcileDanglingInProgress('p1', 'n1', 'failed');
    assert.equal(failed.length, 1);
    assert.equal(failed[0]?.status, 'failed');
    assert.ok(failed[0]?.completedAt !== null);
  } finally { db.close(); }
});

test('4. cloneIncompleteTasksForBranch clones non-terminal tasks & remaps intra-branch links', () => {
  const { db, repo } = openRepo();
  try {
    repo.setTasks({
      projectId: 'p1', nodeId: 'src',
      tasks: [
        { id: 'ext-done', title: 'Completed parent', status: 'completed' },
        { id: 'p-root', parentTaskId: 'ext-done', title: 'Active root', status: 'in_progress', blockedBy: ['ext-done'] },
        { id: 'c-child', parentTaskId: 'p-root', title: 'Blocked child', status: 'blocked', blockedBy: ['p-root', 'ext-done'] },
        { id: 'skipped', title: 'Skipped task', status: 'skipped' },
        { id: 'failed', title: 'Failed task', status: 'failed' },
      ],
    });
    const cloned = repo.cloneIncompleteTasksForBranch({ projectId: 'p1', sourceNodeId: 'src', targetNodeId: 'dst' });
    assert.equal(cloned.length, 2);
    const rootClone = cloned.find((t) => t.title === 'Active root')!;
    const childClone = cloned.find((t) => t.title === 'Blocked child')!;
    assert.notEqual(rootClone.id, 'p-root');
    assert.equal(rootClone.status, 'pending');
    assert.equal(rootClone.sourceKind, 'branch_clone');
    assert.equal(rootClone.sourceId, 'p-root');
    assert.equal(rootClone.parentTaskId, null);
    assert.deepEqual(rootClone.blockedBy, []);
    assert.equal(childClone.status, 'blocked');
    assert.equal(childClone.parentTaskId, rootClone.id);
    assert.deepEqual(childClone.blockedBy, [rootClone.id]);

    // Mutating cloned branch leaves source branch untouched
    repo.updateTask(rootClone.id, { status: 'completed', title: 'Mutated' });
    repo.deleteTask(childClone.id);
    assert.equal(repo.getTaskById('p-root')?.status, 'in_progress');
    assert.equal(repo.getTaskById('c-child')?.status, 'blocked');
  } finally { db.close(); }
});

test('5. QuickChatTasksStore checklist CRUD, reconcile, and ON DELETE CASCADE', () => {
  const rawDb = new DatabaseSync(':memory:');
  try {
    const store = new QuickChatStore(rawDb);
    const conv = store.create({ id: 'imp-1', title: 'Scratch' });
    const setRes = store.tasks.setTasks(conv.id, [{ title: 'Step 1', status: 'completed' }, { title: 'Step 2', status: 'in_progress' }]);
    assert.equal(setRes.length, 2);
    const added = store.tasks.create(conv.id, { title: 'Step 3', description: 'Check output' });
    assert.equal(added.sortOrder, 2);
    store.tasks.update(added.id, { status: 'skipped', resultSummary: 'N/A' });
    store.tasks.reorder(conv.id, [added.id, setRes[1]!.id, setRes[0]!.id]);
    assert.deepEqual(store.tasks.list(conv.id).map((t) => t.title), ['Step 3', 'Step 2', 'Step 1']);

    const reconciled = store.tasks.reconcileDanglingInProgress(conv.id);
    assert.equal(reconciled.length, 1);
    assert.equal(reconciled[0]?.status, 'pending');
    assert.equal(store.tasks.delete(added.id), true);
    assert.equal(store.tasks.list(conv.id).length, 2);

    store.delete(conv.id);
    const remaining = rawDb.prepare('SELECT COUNT(*) AS cnt FROM quick_chat_tasks WHERE conversation_id = ?').get(conv.id) as { cnt: number };
    assert.equal(Number(remaining.cnt), 0);
  } finally { rawDb.close(); }
});
