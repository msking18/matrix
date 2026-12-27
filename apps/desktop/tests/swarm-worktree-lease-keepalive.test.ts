/**
 * @fileoverview TDD tests for Finding 3 (`stopScopedProcesses` + `FileLeaseGuard`)
 * and Finding 5 (`SwarmOrchestrator.getActiveCount` + daemon `hasKeepAliveWork`).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { LLMChatRequest } from '../../../packages/shared-types/src/index.ts';
import { applyMigrations, MatrixDatabase, SwarmRepository } from '../../../packages/storage/src/index.ts';
import { DaemonEventBus } from '../src/server/daemon/daemon-event-bus.ts';
import { startMatrixDaemon } from '../src/server/daemon/matrix-daemon.ts';
import { SubAgentManager } from '../src/server/subagents/subagent-manager.ts';
import { buildSubAgentToolHooks } from '../src/server/subagents/turn-subagent-wiring.helper.ts';
import { SwarmOrchestrator } from '../src/server/swarm/swarm-orchestrator.ts';
import { SwarmWorktreeCoordinator } from '../src/server/swarm/swarm-worktree-coordinator.ts';
import { buildWorkerToolContext } from '../src/server/swarm/swarm-worker-runner.helper.ts';
import { executeAgentTool } from '../src/server/turns/tools/agent-tools-executor.ts';
import { BackgroundTaskManager } from '../src/server/turns/runtime/background-task-manager.ts';
import { FileLeaseGuard } from '../src/server/turns/guards/file-lease-guard.ts';
import { bootstrapWorkspaceControlPlane } from '../src/server/workspace/workspace-bootstrap.ts';
import { WorkspaceRuntime } from '../src/server/workspace/workspace-runtime.ts';
import { createMockAdapter, initTempGitRepo, rmSafe, waitUntil, worktreeWriteTool } from './swarm-orchestrator-fixtures.ts';

describe('Finding 3 & 5: Worktree EBUSY stopScopedProcesses, FileLeaseGuard & Daemon KeepAlive', () => {
  it('1. Swarm worktree reconciliation kills scoped background tasks inside worktreePath only', async () => {
    const repo = initTempGitRepo('swarm-ebusy-');
    writeFileSync(join(repo, 'keepalive.mjs'), 'setTimeout(() => {}, 15000);\n', 'utf8');
    const rt = new WorkspaceRuntime({ workspaceDir: repo, masterPassphrase: 'pw', seedDemo: false });
    let rootBgId = '', wtBgId = '';
    try {
      const rootBg = rt.backgroundTaskManager.startBackgroundCommand({ command: `node -e "setTimeout(() => {}, 15000)"`, cwd: repo, bypassSandbox: true });
      assert.equal(rootBg.ok, true);
      rootBgId = rootBg.taskId!;
      const adapter = createMockAdapter(async function* (req: LLMChatRequest) {
        if (req.messages.some((m) => m.role === 'tool')) { yield { type: 'text', text: 'done' }; return; }
        yield { type: 'tool_call', toolCall: { id: 'w1', name: 'write_file', arguments: { filePath: 'wt.txt', content: 'hi\n' } } };
      });
      const deps = (rt.swarmOrchestrator as unknown as { deps: { resolveAdapter?: unknown; executeTool?: unknown } }).deps;
      deps.resolveAdapter = async () => ({ adapter, apiKeyId: null });
      deps.executeTool = async (ctx, call) => {
        wtBgId = rt.backgroundTaskManager.startBackgroundCommand({ command: `node -e "setTimeout(() => {}, 15000)"`, cwd: ctx.workspaceDir!, bypassSandbox: true }).taskId!;
        return worktreeWriteTool(ctx, call);
      };
      const snap = await rt.swarmOrchestrator.spawnSwarm({ projectId: rt.projectId, title: 'Worktree EBUSY', isolationMode: 'worktree', workers: [{ id: 'w-ebusy', name: 'w-ebusy', role: 'coder' }] });
      await waitUntil(() => rt.swarmRepo.getSession(snap.session.id)?.status === 'COMPLETED', 8000);
      await waitUntil(() => rt.backgroundTaskManager.get(wtBgId)?.status === 'killed', 3000);
      assert.equal(rt.backgroundTaskManager.get(wtBgId)?.status, 'killed');
      assert.equal(rt.backgroundTaskManager.get(rootBgId)?.status, 'running');
    } finally { rt.close(); rmSafe(repo); }
  });

  it('2. SubAgent worktree wiring passes stopScopedProcesses on reconcile', async () => {
    const repo = initTempGitRepo('subagent-ebusy-');
    writeFileSync(join(repo, 'keepalive.mjs'), 'setTimeout(() => {}, 15000);\n', 'utf8');
    const bgMgr = new BackgroundTaskManager(), mgr = new SubAgentManager();
    mgr.setWorkspaceDir(repo);
    let wtBgId = '';
    try {
      const rootBg = bgMgr.startBackgroundCommand({ command: `node -e "setTimeout(() => {}, 15000)"`, cwd: repo, bypassSandbox: true });
      assert.equal(rootBg.ok, true);
      let step = 0;
      const adapter = createMockAdapter(async function* () {
        if (step++ === 0) yield { type: 'tool_call', toolCall: { id: 'ed1', name: 'write_file', arguments: { filePath: 'sub.txt', content: 'ok\n' } } };
        else yield { type: 'text', text: 'done' };
      });
      const hooks = buildSubAgentToolHooks({
        ws: { workspaceDir: repo, projectId: 'p1', turnsRepo: undefined, dagRepo: undefined as never, usageRepo: undefined as never, provRepo: undefined as never, turnService: undefined as never, scanner: undefined as never, skillsManager: undefined as never, mcpRegistry: undefined as never, dlpFirewall: undefined as never, subagentManager: mgr, backgroundTaskManager: bgMgr, worktreeCoordinator: new SwarmWorktreeCoordinator() },
        parentTarget: { mode: 'project', projectId: 'p1', provider: 'google', modelId: 'gemini-2.5-flash' },
        sig: new AbortController().signal, isolation: 'worktree', emitProgress: () => undefined,
        resolveAdapter: async () => ({ adapter, apiKeyId: null }),
        executeTool: async (ctx) => {
          wtBgId = bgMgr.startBackgroundCommand({ command: `node -e "setTimeout(() => {}, 15000)"`, cwd: ctx.workspaceDir!, bypassSandbox: true }).taskId!;
          writeFileSync(join(ctx.workspaceDir!, 'sub.txt'), 'ok\n', 'utf8');
          return { output: 'wrote', editedFile: 'sub.txt' };
        },
      });
      const res = await hooks.spawnSubagent!({ task: 'Create sub.txt', role: 'coder', isolation: 'worktree' });
      assert.equal(res.ok, true);
      assert.equal(bgMgr.get(wtBgId)?.status, 'killed');
      assert.equal(bgMgr.get(rootBg.taskId!)?.status, 'running');
    } finally { bgMgr.killAll(); rmSafe(repo); }
  });

  it('3. FileLeaseGuard is threaded into shared swarm workers and released in finally cleanup', async () => {
    const root = mkdtempSync(join(tmpdir(), 'swarm-lease-')), wsDir = join(root, 'ws'), wsDir2 = join(root, 'ws2');
    mkdirSync(wsDir); mkdirSync(wsDir2);
    writeFileSync(join(wsDir2, 'shared.txt'), 'init\n', 'utf8');
    const plane = await bootstrapWorkspaceControlPlane({ workspaceDir: wsDir, globalDbPath: join(root, 'global.db'), seedDemo: false });
    const leaseGuard = new FileLeaseGuard();
    try {
      const rt = plane.resolveRuntime();
      assert.ok((rt.swarmOrchestrator as unknown as { deps: { fileLeaseGuard?: FileLeaseGuard } }).deps.fileLeaseGuard);
      const s0 = rt.swarmRepo.createSession({ projectId: rt.projectId, title: 'Lease' });
      const w0 = rt.swarmRepo.createWorker({ id: 'w1', swarmId: s0.id, name: 'w1', role: 'coder', isolationMode: 'shared' });
      const ctxShared = buildWorkerToolContext({ session: s0, worker: w0, workspaceDir: wsDir, workspaceId: 'ws-1', swarmRepo: rt.swarmRepo, eventBus: plane.eventBus, admissionGuard: undefined as never, fileLeaseGuard: leaseGuard });
      assert.equal(ctxShared.runId, 'swarm-worker-w1');
      assert.equal(ctxShared.isSharedTree, true);
      assert.equal(ctxShared.fileLeaseGuard, leaseGuard);
    } finally { plane.close(); }

    const rtLease = new WorkspaceRuntime({ workspaceDir: wsDir2, workspaceId: 'ws-1', fileLeaseGuard: leaseGuard, masterPassphrase: 'pw', seedDemo: false });
    try {
      await leaseGuard.claimForEdit({ workspaceId: 'ws-1', workspaceDir: wsDir2, filePath: 'shared.txt', runId: 'other-run', nodeId: 'n-other' });
      let workerSawLeaseError = false;
      const adapter = createMockAdapter(async function* (req: LLMChatRequest) {
        if (req.messages.some((m) => m.role === 'tool')) { yield { type: 'text', text: 'finished' }; return; }
        yield { type: 'tool_call', toolCall: { id: 'e1', name: 'write_file', arguments: { filePath: 'shared.txt', content: 'clash\n' } } };
      });
      const deps = (rtLease.swarmOrchestrator as unknown as { deps: { resolveAdapter?: unknown; executeTool?: unknown } }).deps;
      deps.resolveAdapter = async () => ({ adapter, apiKeyId: null });
      deps.executeTool = async (ctx, call) => {
        try { return await executeAgentTool(ctx, call); } catch (err) {
          workerSawLeaseError = /File lease conflict/i.test(err instanceof Error ? err.message : String(err));
          throw err;
        }
      };
      await rtLease.swarmOrchestrator.spawnSwarm({ projectId: rtLease.projectId, title: 'Shared Lease', isolationMode: 'shared', workers: [{ id: 'w-share', name: 'w-share', role: 'coder' }] });
      await waitUntil(() => rtLease.swarmRepo.getWorker('w-share')?.status === 'FAILED', 8000);
      assert.equal(workerSawLeaseError, true);

      leaseGuard.releaseRun('other-run');
      const snap2 = await rtLease.swarmOrchestrator.spawnSwarm({ projectId: rtLease.projectId, title: 'Shared Lease 2', isolationMode: 'shared', workers: [{ id: 'w-share-2', name: 'w-share-2', role: 'coder' }] });
      await waitUntil(() => rtLease.swarmRepo.getSession(snap2.session.id)?.status === 'COMPLETED', 8000);
      assert.equal(leaseGuard.listActiveLeases('ws-1').length, 0);
    } finally { rtLease.close(); rmSafe(root); }
  });

  it('4. SwarmOrchestrator.getActiveCount and matrix-daemon hasKeepAliveWork track active swarms', async () => {
    const root = mkdtempSync(join(tmpdir(), 'daemon-swarm-')), wsDir = join(root, 'ws');
    mkdirSync(wsDir);
    const db = new MatrixDatabase(':memory:');
    applyMigrations(db);
    const swarmRepo = new SwarmRepository(db);
    const orch = new SwarmOrchestrator({ projectId: 'p1', workspaceDir: wsDir, swarmRepo, eventBus: new DaemonEventBus() });
    const s = swarmRepo.createSession({ projectId: 'p1', title: 'Count Test' });
    const wq = swarmRepo.createWorker({ swarmId: s.id, name: 'q', role: 'coder', status: 'QUEUED' });
    const ww = swarmRepo.createWorker({ swarmId: s.id, name: 'w', role: 'coder', status: 'WAITING' });
    const wp = swarmRepo.createWorker({ swarmId: s.id, name: 'p', role: 'coder', status: 'PAUSED' });
    assert.equal(orch.getActiveCount(), 3);
    swarmRepo.updateWorker(wq.id, { status: 'COMPLETED' });
    swarmRepo.updateWorker(ww.id, { status: 'FAILED' });
    swarmRepo.updateWorker(wp.id, { status: 'ABORTED' });
    swarmRepo.updateSession(s.id, { status: 'COMPLETED' });
    assert.equal(orch.getActiveCount(), 0);
    orch.dispose();
    db.close();

    const daemon = await startMatrixDaemon({ port: 0, headless: false, workspaceDir: wsDir, lockPath: join(root, 'daemon.json'), globalDbPath: join(root, 'global.db') });
    try {
      assert.equal(daemon.hasKeepAliveWork(), false);
      const rt = daemon.server.getControlPlane()!.resolveRuntime();
      const ds = rt.swarmRepo.createSession({ projectId: rt.projectId, title: 'Daemon KeepAlive' });
      const dw = rt.swarmRepo.createWorker({ swarmId: ds.id, name: 'dw', role: 'coder', status: 'RUNNING' });
      assert.equal(daemon.hasKeepAliveWork(), true);
      rt.swarmRepo.updateWorker(dw.id, { status: 'COMPLETED' });
      rt.swarmRepo.updateSession(ds.id, { status: 'COMPLETED' });
      assert.equal(daemon.hasKeepAliveWork(), false);
    } finally { await daemon.stop(); rmSafe(root); }
  });
});
