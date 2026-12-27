import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';
import { DaemonEventBus } from '../src/server/daemon/daemon-event-bus.ts';
import { WorkspaceRuntimePool } from '../src/server/workspace/workspace-runtime-pool.ts';

test('WorkspaceRuntimePool keeps two projects open simultaneously without aborting either', () => {
  const root = mkdtempSync(join(tmpdir(), 'matrix-pool-'));
  const dirA = join(root, 'proj-a');
  const dirB = join(root, 'proj-b');
  mkdirSync(dirA);
  mkdirSync(dirB);
  const reg = new GlobalRegistryService({ globalDbPath: join(root, 'global.db') });
  const bus = new DaemonEventBus();
  const openedTopics: string[] = [];
  bus.subscribe(['workspace.opened'], (e) => openedTopics.push(e.workspaceId ?? ''));
  const pool = new WorkspaceRuntimePool({ globalRegistry: reg, eventBus: bus, idleTtlMs: 100 });
  try {
    const a = pool.open(dirA);
    const b = pool.open(dirB);
    assert.notEqual(a.workspaceId, b.workspaceId);
    assert.equal(pool.get(a.workspaceId)?.hasWorkspace, true);
    assert.equal(pool.get(b.workspaceId)?.hasWorkspace, true);
    assert.equal(pool.listOpen().length, 2);
    assert.deepEqual(openedTopics, [a.workspaceId, b.workspaceId]);

    // Re-opening by directory or workspaceId reuses the existing runtime
    assert.equal(pool.open(dirA).runtime, a.runtime);
    assert.equal(pool.open(b.workspaceId).runtime, b.runtime);
    assert.equal(openedTopics.length, 2);
  } finally {
    pool.closeAll();
    reg.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('WorkspaceRuntimePool refuses to evict workspaces with active turns or attached clients', () => {
  const root = mkdtempSync(join(tmpdir(), 'matrix-evict-'));
  const dirA = join(root, 'proj-a');
  mkdirSync(dirA);
  let activeTurns = 1;
  const reg = new GlobalRegistryService({ globalDbPath: join(root, 'global.db') });
  const pool = new WorkspaceRuntimePool({
    globalRegistry: reg,
    eventBus: new DaemonEventBus(),
    idleTtlMs: 50,
    getActiveTurnCount: () => activeTurns,
  });
  try {
    const a = pool.open(dirA);
    assert.deepEqual(pool.evictIdle(Date.now() + 5000), []);
    activeTurns = 0;
    pool.attachClient('win-1', a.workspaceId);
    assert.deepEqual(pool.evictIdle(Date.now() + 5000), []);
    pool.detachClient('win-1');
    assert.deepEqual(pool.evictIdle(Date.now() + 5000), [a.workspaceId]);
    assert.equal(pool.get(a.workspaceId), null);
  } finally {
    pool.closeAll();
    reg.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('WorkspaceRuntimePool tracks focus order, client reattachment, and idle TTL boundary', () => {
  const root = mkdtempSync(join(tmpdir(), 'matrix-focus-'));
  const dirA = join(root, 'proj-a');
  const dirB = join(root, 'proj-b');
  mkdirSync(dirA);
  mkdirSync(dirB);
  const reg = new GlobalRegistryService({ globalDbPath: join(root, 'global.db') });
  const bus = new DaemonEventBus();
  const pool = new WorkspaceRuntimePool({ globalRegistry: reg, eventBus: bus, idleTtlMs: 500 });
  try {
    assert.equal(pool.getDefault(), null);
    const a = pool.open(dirA);
    const b = pool.open(dirB);
    assert.equal(pool.getDefault(), b.runtime);

    pool.setFocused(a.workspaceId);
    assert.equal(pool.getDefault(), a.runtime);

    pool.attachClient('win-1', a.workspaceId);
    pool.attachClient('win-1', b.workspaceId);
    const summaries = Object.fromEntries(pool.listOpen().map((s) => [s.workspaceId, s]));
    assert.equal(summaries[a.workspaceId].attachedClients, 0);
    assert.equal(summaries[b.workspaceId].attachedClients, 1);

    // Within TTL (not evicted yet)
    pool.touch(a.workspaceId);
    assert.deepEqual(pool.evictIdle(Date.now() + 100), []);
    // Past TTL for A, while B stays pinned by attached client
    assert.deepEqual(pool.evictIdle(Date.now() + 5000), [a.workspaceId]);
    assert.equal(pool.getDefault(), b.runtime);
  } finally {
    pool.closeAll();
    reg.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('WorkspaceRuntimePool refuses to evict workspaces with running background tasks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'matrix-bg-evict-'));
  const dirA = join(root, 'proj-a');
  mkdirSync(dirA);
  writeFileSync(join(dirA, 'sleep.mjs'), 'setTimeout(() => {}, 400);\n', 'utf8');
  const reg = new GlobalRegistryService({ globalDbPath: join(root, 'global.db') });
  const pool = new WorkspaceRuntimePool({ globalRegistry: reg, eventBus: new DaemonEventBus(), idleTtlMs: 2_000 });
  try {
    const a = pool.open(dirA);
    const bg = a.runtime.backgroundTaskManager.startBackgroundCommand({
      command: 'node sleep.mjs',
      cwd: dirA,
      bypassSandbox: true,
    });
    assert.equal(bg.ok, true);
    assert.equal(pool.listOpen()[0].activeBgTasks, 1);
    assert.deepEqual(pool.evictIdle(Date.now() + 5000), []);
    const deadline = Date.now() + 3000;
    while (bg.taskId && a.runtime.backgroundTaskManager.get(bg.taskId)?.status === 'running' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.deepEqual(pool.evictIdle(Date.now() + 5000), [a.workspaceId]);
  } finally {
    pool.closeAll();
    reg.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('WorkspaceRuntimePool refuses to evict workspaces with active swarms', async () => {
  const root = mkdtempSync(join(tmpdir(), 'matrix-swarm-evict-'));
  const dirA = join(root, 'proj-a');
  mkdirSync(dirA);
  const reg = new GlobalRegistryService({ globalDbPath: join(root, 'global.db') });
  const pool = new WorkspaceRuntimePool({ globalRegistry: reg, eventBus: new DaemonEventBus(), idleTtlMs: 60_000 });
  try {
    const a = pool.open(dirA);
    const session = a.runtime.swarmRepo.createSession({ projectId: a.runtime.projectId, title: 'Active Swarm' });
    const worker = a.runtime.swarmRepo.createWorker({ swarmId: session.id, name: 'w1', role: 'coder', status: 'RUNNING' });
    assert.equal(a.runtime.swarmOrchestrator.getActiveCount(), 1);
    assert.equal(pool.listOpen()[0].activeSwarms, 1);
    assert.deepEqual(pool.evictIdle(Date.now() + 120_000), []);

    a.runtime.swarmRepo.updateWorker(worker.id, { status: 'COMPLETED' });
    a.runtime.swarmRepo.updateSession(session.id, { status: 'COMPLETED', completedAt: new Date().toISOString() });
    assert.equal(a.runtime.swarmOrchestrator.getActiveCount(), 0);
    assert.deepEqual(pool.evictIdle(Date.now() + 120_000), [a.workspaceId]);
  } finally {
    pool.closeAll();
    reg.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
