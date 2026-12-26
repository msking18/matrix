/**
 * @fileoverview TDD tests for Task 7: Swarm IPC contracts, preload allowlist,
 * explicit `workspaceId` scoped server handlers, and `swarm.*` SSE forwarding.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ALLOWED_DESKTOP_IPC_CHANNELS } from '../src/preload/preload-bridge.ts';
import { SWARM_IPC_CHANNELS } from '../src/ipc/swarm-contracts.ts';
import { createSwarmIpcHandlers } from '../src/server/ipc/swarm-ipc-handlers.ts';
import { ControlPlaneServer } from '../src/server/http/control-plane-server.ts';
import { SwarmArtifactStore } from '../src/server/swarm/swarm-artifact-store.ts';
import { applySettingsPatch, DEFAULT_MATRIX_SETTINGS } from '../src/server/registry/matrix-settings.helper.ts';
import { createSwarmTestHarness } from './swarm-orchestrator-fixtures.ts';
import type { WorkspaceRuntime } from '../src/server/workspace/workspace-runtime.ts';
import { applyMigrations, MatrixDatabase, SwarmRepository } from '../../../packages/storage/src/index.ts';

const safeRm = (d: string) => { try { rmSync(d, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch { /* win lock */ } };

const EXPECTED_CHANNELS = [
  'swarm:list', 'swarm:get', 'swarm:spawn', 'swarm:cancel', 'swarm:sendMessage',
  'swarm:pauseWorker', 'swarm:resumeWorker', 'swarm:cancelWorker', 'swarm:revertWorker',
  'swarm:getArtifact', 'swarm:resolveConflict',
] as const;

describe('Phase 4 Task 7: Swarm IPC Contracts, Handlers & Real-Time SSE', () => {
  it('1. allowlists all 11 swarm:* channels in ALLOWED_DESKTOP_IPC_CHANNELS and auth-client SSE topics', () => {
    assert.deepEqual([...SWARM_IPC_CHANNELS], [...EXPECTED_CHANNELS]);
    for (const ch of EXPECTED_CHANNELS) {
      assert.equal(ALLOWED_DESKTOP_IPC_CHANNELS.has(ch), true, `${ch} should be allowlisted`);
    }
    const authClientSrc = readFileSync(new URL('../src/ui/components/core/auth-client.js', import.meta.url), 'utf8');
    for (const topic of ['swarm.updated', 'swarm.message', 'swarm.escalated', 'swarm.conflict', 'swarm.completed']) {
      assert.equal(authClientSrc.includes(topic), true, `auth-client KNOWN_DAEMON_TOPICS should include ${topic}`);
    }
  });

  it('2. createSwarmIpcHandlers enforces explicit workspaceId and delegates all 11 channels', async () => {
    const db = new MatrixDatabase(':memory:');
    applyMigrations(db);
    const swarmRepo = new SwarmRepository(db);
    const artifactStore = new SwarmArtifactStore(swarmRepo);
    const calls: string[] = [];
    const sampleSession = swarmRepo.createSession({ id: 'sw-1', projectId: 'proj-a', title: 'Alpha Swarm', status: 'CONFLICT' });
    const sampleWorker = swarmRepo.createWorker({ id: 'w-1', swarmId: 'sw-1', name: 'backend', role: 'coder', status: 'RUNNING' });
    const snapshot = { session: sampleSession, workers: [sampleWorker] };
    const art = artifactStore.save({ projectId: 'proj-a', swarmId: 'sw-1', ownerAgentId: 'w-1', kind: 'output', title: 'Out', content: 'abcdefghij' });
    const msg = swarmRepo.appendMessage({ projectId: 'proj-a', swarmId: 'sw-1', fromAgentId: 'w-1', fromName: 'backend', toTarget: 'coordinator', kind: 'status', summary: 'Ready' });

    const fakeRt = {
      hasWorkspace: true, projectId: 'proj-a', workspaceDir: '/tmp/proj-a', swarmRepo, swarmArtifactStore: artifactStore,
      swarmMailbox: { listSwarmFeed: (pid: string, sid: string) => { calls.push(`feed:${pid}:${sid}`); return [msg]; } },
      swarmOrchestrator: {
        listSwarms: (p?: string) => { calls.push(`list:${p ?? ''}`); return [snapshot]; },
        getSwarm: (id: string) => { calls.push(`get:${id}`); return id === 'sw-1' ? snapshot : null; },
        spawnSwarm: async (inp: { projectId: string; title: string }) => { calls.push(`spawn:${inp.projectId}:${inp.title}`); return snapshot; },
        cancelSwarm: async (id: string) => { calls.push(`cancel:${id}`); return { ok: true }; },
        sendHumanMessage: async (sid: string, w: string, t: string) => { calls.push(`msg:${sid}:${w}:${t}`); return { ok: true, wokeWorker: true }; },
        pauseWorker: (sid: string, wid: string) => { calls.push(`pause:${sid}:${wid}`); return { ok: true }; },
        resumeWorker: (sid: string, wid: string) => { calls.push(`resume:${sid}:${wid}`); return { ok: true }; },
        cancelWorker: async (sid: string, wid: string) => { calls.push(`cancelW:${sid}:${wid}`); return { ok: true }; },
        revertWorker: async (sid: string, wid: string) => { calls.push(`revertW:${sid}:${wid}`); return { ok: true, restoredFiles: ['a.ts'] }; },
        resolveConflict: async (sid: string, inp: { strategy: string }) => { calls.push(`resolve:${sid}:${inp.strategy}`); return snapshot; },
      },
    } as unknown as WorkspaceRuntime;

    const seenWs: Array<string | undefined> = [];
    const handlers = createSwarmIpcHandlers({
      getRuntime: (wsId?: string) => {
        seenWs.push(wsId);
        if (wsId === 'ws-missing') throw new Error('Unknown workspaceId: ws-missing');
        if (wsId === 'ws-unbound') return { hasWorkspace: false } as WorkspaceRuntime;
        return fakeRt;
      },
    });

    try {
      const listRes = await handlers['swarm:list']({ workspaceId: 'ws-a', parentNodeId: 'n-1' });
      assert.equal(listRes.swarms.length, 1);
      const getRes = await handlers['swarm:get']({ workspaceId: 'ws-a', swarmId: 'sw-1' });
      assert.equal(getRes.swarm?.session.id, 'sw-1');
      assert.equal(getRes.messages.length, 1);
      const spawnRes = await handlers['swarm:spawn']({ workspaceId: 'ws-a', title: 'New Swarm', workers: [{ name: 'w', role: 'coder' }] });
      assert.equal(spawnRes.swarm.session.id, 'sw-1');
      assert.deepEqual(await handlers['swarm:sendMessage']({ workspaceId: 'ws-a', swarmId: 'sw-1', workerNameOrId: 'backend', text: 'hi' }), { ok: true, wokeWorker: true });
      assert.deepEqual(await handlers['swarm:pauseWorker']({ workspaceId: 'ws-a', swarmId: 'sw-1', workerId: 'w-1' }), { ok: true });
      assert.deepEqual(await handlers['swarm:resumeWorker']({ workspaceId: 'ws-a', swarmId: 'sw-1', workerId: 'w-1' }), { ok: true });
      assert.deepEqual(await handlers['swarm:cancelWorker']({ workspaceId: 'ws-a', swarmId: 'sw-1', workerId: 'w-1' }), { ok: true });
      assert.deepEqual(await handlers['swarm:revertWorker']({ workspaceId: 'ws-a', swarmId: 'sw-1', workerId: 'w-1' }), { ok: true, restoredFiles: ['a.ts'] });
      const artRes = await handlers['swarm:getArtifact']({ workspaceId: 'ws-a', artifactId: art.id, offset: 2, limit: 4 });
      assert.equal(artRes.ok, true);
      assert.equal(artRes.content, 'cdef');
      assert.equal(artRes.nextOffset, 6);
      const resConf = await handlers['swarm:resolveConflict']({ workspaceId: 'ws-a', swarmId: 'sw-1', strategy: 'manual' });
      assert.equal(resConf.swarm.session.id, 'sw-1');
      assert.deepEqual(await handlers['swarm:cancel']({ workspaceId: 'ws-a', swarmId: 'sw-1' }), { ok: true, swarmId: 'sw-1' });
      assert.ok(seenWs.every((w) => w === 'ws-a'));
      assert.deepEqual(calls, [
        'list:n-1', 'get:sw-1', 'feed:proj-a:sw-1', 'spawn:proj-a:New Swarm', 'msg:sw-1:backend:hi',
        'pause:sw-1:w-1', 'resume:sw-1:w-1', 'cancelW:sw-1:w-1', 'revertW:sw-1:w-1', 'resolve:sw-1:manual', 'cancel:sw-1',
      ]);
      await assert.rejects(() => handlers['swarm:list']({ workspaceId: 'ws-missing' }), /Unknown workspaceId/);
      await assert.rejects(() => handlers['swarm:list']({ workspaceId: 'ws-unbound' }), /No active project workspace/);
    } finally { db.close(); }
  });

  it('3. ControlPlaneServer routes workspace-scoped swarm:* IPC and forwards swarm.* events over SSE', async () => {
    const root = mkdtempSync(join(tmpdir(), 'p4-t7-sse-'));
    const dirA = join(root, 'ws-a'), dirB = join(root, 'ws-b');
    mkdirSync(dirA, { recursive: true }); mkdirSync(dirB, { recursive: true });
    const srv = new ControlPlaneServer({ workspaceDir: dirA, globalDbPath: join(root, 'global.db'), port: 0, enableLiveHardware: false });
    const post = async (url: string, channel: string, payload: unknown, auth: Record<string, string>) => {
      const r = await fetch(`${url}/api/ipc`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth }, body: JSON.stringify({ channel, payload }) });
      return r.json() as Promise<{ ok: boolean; result?: unknown; error?: string }>;
    };
    try {
      const addr = await srv.start();
      const auth = { Authorization: `Bearer ${srv.getAuthToken()}` };
      const openA = await post(addr.url, 'workspace:openPooled', { workspaceDir: dirA }, auth);
      const openB = await post(addr.url, 'workspace:openPooled', { workspaceDir: dirB }, auth);
      const wsA = (openA.result as { workspaceId: string }).workspaceId;
      const wsB = (openB.result as { workspaceId: string }).workspaceId;
      const plane = srv.getControlPlane()!;
      const rtA = plane.resolveRuntime(wsA);
      rtA.swarmRepo.createSession({ id: 'sw-only-a', projectId: rtA.projectId, title: 'Workspace A Swarm' });

      const listA = await post(addr.url, 'swarm:list', { workspaceId: wsA }, auth);
      const listB = await post(addr.url, 'swarm:list', { workspaceId: wsB }, auth);
      assert.equal(listA.ok, true);
      assert.equal((listA.result as { swarms: Array<{ session: { id: string } }> }).swarms[0]?.session.id, 'sw-only-a');
      assert.equal((listB.result as { swarms: unknown[] }).swarms.length, 0);

      const ac = new AbortController();
      const sseRes = await fetch(`${addr.url}/api/events?topics=swarm.*`, { headers: auth, signal: ac.signal });
      assert.equal(sseRes.status, 200);
      const reader = sseRes.body!.getReader();
      const dec = new TextDecoder();
      let buf = dec.decode((await reader.read()).value, { stream: true });
      assert.match(buf, /: connected/);

      plane.eventBus.publish({ topic: 'turn.started', source: 'test', workspaceId: wsA, payload: { ignore: true } });
      plane.eventBus.publish({ topic: 'swarm.updated', source: 'swarm-orchestrator', workspaceId: wsA, payload: { swarmId: 'sw-only-a', status: 'RUNNING' } });
      plane.eventBus.publish({ topic: 'swarm.message', source: 'swarm-ipc-mailbox', workspaceId: wsA, payload: { swarmId: 'sw-only-a', kind: 'status' } });
      plane.eventBus.publish({ topic: 'swarm.conflict', source: 'swarm-orchestrator', workspaceId: wsA, payload: { swarmId: 'sw-only-a', conflicts: ['a.ts'] } });
      plane.eventBus.publish({ topic: 'swarm.completed', source: 'swarm-orchestrator', workspaceId: wsA, payload: { swarmId: 'sw-only-a' } });

      const deadline = Date.now() + 2000;
      while (!buf.includes('swarm.completed') && Date.now() < deadline) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buf += dec.decode(chunk.value, { stream: true });
      }
      ac.abort();
      for (const topic of ['swarm.updated', 'swarm.message', 'swarm.conflict', 'swarm.completed']) {
        assert.equal(buf.includes(`event: ${topic}`), true, `SSE should stream ${topic}`);
      }
      assert.equal(buf.includes('turn.started'), false);
    } finally { await srv.stop(); safeRm(root); }
  });

  it('4. defaultSwarmBudgetTokens defaults to null, validates bounds, and applies when spawnSwarm omits budgetTokens', async () => {
    assert.equal(DEFAULT_MATRIX_SETTINGS.orchestration.defaultSwarmBudgetTokens, null);
    const patched = applySettingsPatch(DEFAULT_MATRIX_SETTINGS, { orchestration: { defaultSwarmBudgetTokens: 150000 } }, true);
    assert.equal(patched.orchestration.defaultSwarmBudgetTokens, 150000);
    assert.equal(applySettingsPatch(patched, { orchestration: { defaultSwarmBudgetTokens: null } }, true).orchestration.defaultSwarmBudgetTokens, null);
    assert.throws(() => applySettingsPatch(DEFAULT_MATRIX_SETTINGS, { orchestration: { defaultSwarmBudgetTokens: 50 } }, true), /defaultSwarmBudgetTokens/);

    const h = createSwarmTestHarness({ getDefaultSwarmBudgetTokens: () => 125000 });
    try {
      const s1 = await h.orchestrator.spawnSwarm({ projectId: 'test-project', title: 'Inherited Budget', workers: [{ name: 'w1', role: 'coder' }] });
      const s2 = await h.orchestrator.spawnSwarm({ projectId: 'test-project', title: 'Explicit Budget', budgetTokens: 50000, workers: [{ name: 'w2', role: 'coder' }] });
      assert.equal(s1.session.budgetTokens, 125000);
      assert.equal(s2.session.budgetTokens, 50000);
    } finally { h.orchestrator.dispose(); }
  });
});
