/**
 * @fileoverview TDD test suite for Swarm SQLite schema and repository in `@matrix/storage`.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { applyMigrations, MatrixDatabase, SwarmRepository } from '../src/index.ts';

function openRepo(): { db: MatrixDatabase; repo: SwarmRepository } {
  const db = new MatrixDatabase(':memory:');
  applyMigrations(db);
  return { db, repo: new SwarmRepository(db) };
}

test('1. Swarm session lifecycle: createSession, getSession, listSessions, addSpend, updateSession', () => {
  const { db, repo } = openRepo();
  try {
    const session = repo.createSession({
      projectId: 'proj-1', parentNodeId: 'node-root', title: 'Parallel Auth Overhaul',
      description: 'Refactor login & token auth in parallel', budgetUsd: 5.0,
      budgetTokens: 50000, isolationMode: 'worktree',
    });

    assert.ok(session.id);
    assert.equal(session.projectId, 'proj-1');
    assert.equal(session.parentNodeId, 'node-root');
    assert.equal(session.status, 'RUNNING');
    assert.equal(session.isolationMode, 'worktree');
    assert.equal(session.budgetUsd, 5.0);
    assert.equal(session.budgetTokens, 50000);
    assert.equal(session.spentUsd, 0);
    assert.equal(session.spentTokens, 0);
    assert.equal(session.mergeReportJson, null);

    assert.deepEqual(repo.getSession(session.id), session);
    const list = repo.listSessions('proj-1', 'node-root');
    assert.equal(list.length, 1);
    assert.equal(list[0]?.id, session.id);

    const withSpend = repo.addSpend(session.id, 1.25, 12000);
    assert.equal(withSpend.spentUsd, 1.25);
    assert.equal(withSpend.spentTokens, 12000);

    const withSpend2 = repo.addSpend(session.id, 0.75, 8000);
    assert.equal(withSpend2.spentUsd, 2.0);
    assert.equal(withSpend2.spentTokens, 20000);

    const completedAt = new Date().toISOString();
    const updated = repo.updateSession(session.id, {
      status: 'CONFLICT', mergeReportJson: JSON.stringify({ conflicts: ['src/auth.ts'] }), completedAt,
    });
    assert.equal(updated.status, 'CONFLICT');
    assert.equal(updated.mergeReportJson, '{"conflicts":["src/auth.ts"]}');
    assert.equal(updated.completedAt, completedAt);
  } finally {
    db.close();
  }
});

test('2. Swarm worker lifecycle: createWorker, listWorkers, updateWorker', () => {
  const { db, repo } = openRepo();
  try {
    const session = repo.createSession({ projectId: 'p1', title: 'Test Swarm' });
    const worker1 = repo.createWorker({
      swarmId: session.id, name: 'backend', role: 'Backend Specialist',
      isolationMode: 'worktree', taskId: 't-10',
    });

    assert.ok(worker1.id);
    assert.equal(worker1.swarmId, session.id);
    assert.equal(worker1.name, 'backend');
    assert.equal(worker1.role, 'Backend Specialist');
    assert.equal(worker1.status, 'QUEUED');
    assert.equal(worker1.isolationMode, 'worktree');
    assert.deepEqual(worker1.editedFiles, []);
    assert.equal(worker1.outputArtifactId, null);

    repo.createWorker({
      swarmId: session.id, name: 'frontend', role: 'Frontend Specialist', isolationMode: 'shared',
    });

    const workers = repo.listWorkers(session.id);
    assert.equal(workers.length, 2);
    assert.equal(workers[0]?.name, 'backend');
    assert.equal(workers[1]?.name, 'frontend');

    const updated = repo.updateWorker(worker1.id, {
      status: 'COMPLETED', worktreePath: 'C:/ws/.worktrees/worker-1',
      editedFiles: ['src/api.ts', 'src/db.ts'], totalTokens: 4500, costUsd: 0.15,
      outputArtifactId: 'art-123',
    });

    assert.equal(updated.status, 'COMPLETED');
    assert.equal(updated.worktreePath, 'C:/ws/.worktrees/worker-1');
    assert.deepEqual(updated.editedFiles, ['src/api.ts', 'src/db.ts']);
    assert.equal(updated.totalTokens, 4500);
    assert.equal(updated.costUsd, 0.15);
    assert.equal(updated.outputArtifactId, 'art-123');
    assert.deepEqual(repo.getWorker(worker1.id), updated);
  } finally {
    db.close();
  }
});

test('3. Agent messaging & peer round tracking: appendMessage, listMessages, countPeerRounds', () => {
  const { db, repo } = openRepo();
  try {
    const session = repo.createSession({ projectId: 'p1', title: 'Chat Swarm' });
    const msg1 = repo.appendMessage({
      projectId: 'p1', swarmId: session.id, fromAgentId: 'worker-a', fromName: 'backend',
      toTarget: '@frontend', taskId: 'task-1', kind: 'question',
      summary: 'What format do you need for the token endpoint?', filePaths: ['src/token.ts'],
    });

    assert.ok(msg1.id);
    assert.equal(msg1.roundNumber, 1);
    assert.deepEqual(msg1.filePaths, ['src/token.ts']);
    assert.deepEqual(msg1.deliveredTo, []);

    repo.markMessageDelivered(msg1.id, 'worker-b');
    const msgsAfterDelivery = repo.listMessages({ projectId: 'p1', swarmId: session.id });
    assert.deepEqual(msgsAfterDelivery[0]?.deliveredTo, ['worker-b']);

    const msg2 = repo.appendMessage({
      projectId: 'p1', swarmId: session.id, fromAgentId: 'worker-b', fromName: 'frontend',
      toTarget: '@backend', taskId: 'task-1', kind: 'contract',
      summary: 'Bearer token with expiresIn number', roundNumber: 2,
    });

    repo.appendMessage({
      projectId: 'p1', swarmId: session.id, fromAgentId: 'worker-a', fromName: 'backend',
      toTarget: 'task:task-1', taskId: 'task-1', kind: 'status',
      summary: 'Endpoint drafted in branch', roundNumber: 3,
    });

    assert.equal(repo.listMessages({ projectId: 'p1', taskId: 'task-1' }).length, 3);
    const directTargetMsgs = repo.listMessages({ projectId: 'p1', toTarget: '@backend' });
    assert.equal(directTargetMsgs.length, 1);
    assert.equal(directTargetMsgs[0]?.id, msg2.id);

    // Count peer rounds between worker-a/backend and worker-b/frontend on task-1
    assert.equal(repo.countPeerRounds(session.id, 'task-1', 'worker-a', 'worker-b'), 3);
    assert.equal(repo.countPeerRounds(session.id, 'task-1', 'backend', 'frontend'), 3);
  } finally {
    db.close();
  }
});

test('4. Agent artifacts: saveArtifact, getArtifact, listArtifacts', () => {
  const { db, repo } = openRepo();
  try {
    const content = 'Full lossless output with \n multiline content and symbols { } < >';
    const artifact = repo.saveArtifact({
      projectId: 'p1', swarmId: 'swarm-1', ownerAgentId: 'worker-1',
      kind: 'output', title: 'Worker Output Step 1', content,
    });

    assert.ok(artifact.id);
    assert.equal(artifact.title, 'Worker Output Step 1');
    assert.equal(artifact.content, content);
    assert.equal(artifact.byteLength, Buffer.byteLength(content, 'utf8'));
    assert.equal(artifact.sha256.length, 64);
    assert.deepEqual(repo.getArtifact(artifact.id), artifact);

    const list = repo.listArtifacts({ projectId: 'p1', swarmId: 'swarm-1' });
    assert.equal(list.length, 1);
    const item = list[0]!;
    assert.equal(item.id, artifact.id);
    assert.equal(item.title, artifact.title);
    assert.equal(item.byteLength, artifact.byteLength);
    assert.equal(item.sha256, artifact.sha256);
    assert.equal('content' in item, false);
  } finally {
    db.close();
  }
});
