/**
 * @fileoverview TDD test suite for selective-routing IPC mailbox & lossless artifact store.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { DlpSecretFirewall } from '../../../packages/security-vault/src/index.ts';
import { applyMigrations, MatrixDatabase, SwarmRepository, WorkspaceTasksRepository } from '../../../packages/storage/src/index.ts';
import { DaemonEventBus } from '../src/server/daemon/daemon-event-bus.ts';
import { SwarmArtifactStore } from '../src/server/swarm/swarm-artifact-store.ts';
import { SwarmIpcMailbox, type SwarmIpcEnvelope } from '../src/server/swarm/swarm-ipc-mailbox.ts';

function createHarness() {
  const db = new MatrixDatabase(':memory:');
  applyMigrations(db);
  const swarmRepo = new SwarmRepository(db);
  const tasksRepo = new WorkspaceTasksRepository(db);
  const eventBus = new DaemonEventBus(50);
  const firewall = new DlpSecretFirewall();
  const artifactStore = new SwarmArtifactStore(swarmRepo, firewall);
  const mailbox = new SwarmIpcMailbox({ swarmRepo, tasksRepo, eventBus, firewall });
  return { db, swarmRepo, tasksRepo, eventBus, firewall, artifactStore, mailbox };
}

test('1. Selective direct routing: delivers only to direct recipient, never to unrelated worker', () => {
  const { mailbox, swarmRepo } = createHarness();
  const session = swarmRepo.createSession({ projectId: 'p1', title: 'Auth' });
  swarmRepo.createWorker({ swarmId: session.id, name: 'backend', role: 'API' });
  swarmRepo.createWorker({ swarmId: session.id, name: 'frontend', role: 'UI' });

  const backendDelivered: SwarmIpcEnvelope[] = [];
  const frontendDelivered: SwarmIpcEnvelope[] = [];
  mailbox.registerRecipient('@backend', (env) => backendDelivered.push(env));
  mailbox.registerRecipient('@frontend', (env) => frontendDelivered.push(env));

  const res = mailbox.send({
    projectId: 'p1', swarmId: session.id, fromAgentId: 'coord', fromName: 'coordinator',
    to: '@backend', kind: 'contract', summary: 'Database schema v2',
  });

  assert.equal(res.ok, true);
  assert.equal(backendDelivered.length, 1);
  assert.equal(backendDelivered[0]?.summary, 'Database schema v2');
  assert.equal(frontendDelivered.length, 0);

  const backendInbox = mailbox.getInbox('@backend');
  const frontendInbox = mailbox.getInbox('@frontend');
  assert.equal(backendInbox.length, 1);
  assert.equal(frontendInbox.length, 0);

  const drained = mailbox.drainInbox('@backend');
  assert.equal(drained.length, 1);
  assert.equal(mailbox.getInbox('@backend').length, 0);
});

test('2. Task-channel selective routing: resolves task owner and blockedBy owners, excludes unrelated', () => {
  const { mailbox, tasksRepo } = createHarness();
  tasksRepo.createTask({ id: 't-1', projectId: 'p1', title: 'Core API', ownerId: 'worker-backend' });
  tasksRepo.createTask({ id: 't-2', projectId: 'p1', title: 'Integration Test', ownerId: 'worker-tester', blockedBy: ['t-1'] });
  tasksRepo.createTask({ id: 't-99', projectId: 'p1', title: 'Docs', ownerId: 'worker-docs' });

  const receivedBy: string[] = [];
  mailbox.registerRecipient('worker-backend', () => receivedBy.push('worker-backend'));
  mailbox.registerRecipient('worker-tester', () => receivedBy.push('worker-tester'));
  mailbox.registerRecipient('worker-docs', () => receivedBy.push('worker-docs'));

  const res = mailbox.send({
    projectId: 'p1', fromAgentId: 'worker-lead', fromName: 'lead',
    to: 'task:t-1', taskId: 't-1', kind: 'status', summary: 'API contract updated',
  });

  assert.equal(res.ok, true);
  assert.deepEqual(receivedBy.sort(), ['worker-backend', 'worker-tester']);
  assert.equal(mailbox.getInbox('worker-docs').length, 0);
  assert.equal(mailbox.getInbox('worker-backend').length, 1);
  assert.equal(mailbox.getInbox('worker-tester').length, 1);
});

test('3. Envelope capping & DLP scrubbing: summary capped <= 600 chars and scrubbed', () => {
  const { mailbox, firewall } = createHarness();
  firewall.registerSecret('test-secret', 'super-secret-vault-token-xyz123');

  const longText = 'Bearer super-secret-vault-token-xyz123 ' + 'x'.repeat(1000);
  const res = mailbox.send({
    projectId: 'p1', fromAgentId: 'worker-1', fromName: 'backend',
    to: '@frontend', kind: 'handoff', summary: longText,
    artifactIds: ['art-1', 'art-2'], filePaths: ['src/api.ts'],
  });

  assert.equal(res.ok, true);
  assert.ok(res.message.summary.length <= 600);
  assert.ok(res.message.summary.includes('[REDACTED_MATRIX_SECRET]'));
  assert.ok(!res.message.summary.includes('super-secret-vault-token-xyz123'));
  assert.deepEqual(res.message.artifactIds, ['art-1', 'art-2']);
  assert.deepEqual(res.message.filePaths, ['src/api.ts']);
});

test('4. Circuit breaker (maxPeerRounds): blocks round 6, escalates blocker to coordinator and bus', () => {
  const { mailbox, swarmRepo, eventBus } = createHarness();
  const session = swarmRepo.createSession({ projectId: 'p1', title: 'Collab' });
  const b = swarmRepo.createWorker({ swarmId: session.id, name: 'backend', role: 'API' });
  const f = swarmRepo.createWorker({ swarmId: session.id, name: 'frontend', role: 'UI' });

  const peerDeliveries: string[] = [];
  mailbox.registerRecipient('@backend', (env) => peerDeliveries.push(`@backend:${env.summary}`));
  mailbox.registerRecipient('@frontend', (env) => peerDeliveries.push(`@frontend:${env.summary}`));

  const coordinatorDelivered: SwarmIpcEnvelope[] = [];
  mailbox.registerRecipient('coordinator', (env) => coordinatorDelivered.push(env));

  for (let round = 1; round <= 5; round++) {
    const isOdd = round % 2 === 1;
    const res = mailbox.send({
      projectId: 'p1', swarmId: session.id,
      fromAgentId: isOdd ? b.id : f.id, fromName: isOdd ? b.name : f.name,
      to: isOdd ? '@frontend' : '@backend', taskId: 't-1', kind: 'question',
      summary: `round ${round}`, maxPeerRounds: 5,
    });
    assert.equal(res.ok, true, `round ${round} should succeed`);
    assert.equal(res.escalated, false);
  }
  assert.equal(peerDeliveries.length, 5);

  const res6 = mailbox.send({
    projectId: 'p1', swarmId: session.id,
    fromAgentId: f.id, fromName: f.name,
    to: '@backend', taskId: 't-1', kind: 'question',
    summary: 'round 6 exceeds', maxPeerRounds: 5,
  });

  assert.equal(res6.ok, false);
  assert.equal(res6.escalated, true);
  assert.equal(peerDeliveries.length, 5); // Peer delivery blocked!
  assert.equal(coordinatorDelivered.length, 1);
  assert.equal(coordinatorDelivered[0]?.kind, 'blocker');
  assert.equal(coordinatorDelivered[0]?.toTarget, 'coordinator');

  const escalatedEvents = eventBus.recent().filter((e) => e.topic === 'swarm.escalated');
  assert.equal(escalatedEvents.length, 1);
  assert.equal(escalatedEvents[0]?.payload.roundNumber, 6);
});

test('5. Lossless artifact slicing: stores 12k payload, paginated reads match exact DLP-scrubbed string', () => {
  const { artifactStore, firewall } = createHarness();
  firewall.registerSecret('api-token', 'my-api-secret-key-999');

  const largeContent = 'PREFIX ' + 'my-api-secret-key-999 ' + 'A'.repeat(12000) + ' SUFFIX';
  const saved = artifactStore.save({
    projectId: 'p1', ownerAgentId: 'agent-1', kind: 'output',
    title: 'Huge Output', content: largeContent,
  });

  assert.ok(saved.id);
  assert.ok(saved.sha256);

  let reconstructed = '';
  let offset: number | null = 0;
  let pageCount = 0;

  while (offset !== null) {
    const slice = artifactStore.readSlice(saved.id, { offset, limit: 4000 });
    assert.equal(slice.ok, true);
    assert.equal(slice.sha256, saved.sha256);
    reconstructed += slice.content;
    offset = slice.nextOffset;
    pageCount++;
  }

  assert.ok(pageCount >= 3);
  assert.equal(reconstructed, saved.content);
  assert.ok(reconstructed.includes('[REDACTED_MATRIX_SECRET]'));
  assert.ok(!reconstructed.includes('my-api-secret-key-999'));

  const latest = artifactStore.readLatestAgentOutput('p1', 'agent-1', { offset: 0, limit: 50 });
  assert.equal(latest.ok, true);
  assert.equal(latest.artifactId, saved.id);
});
