import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LLMProviderAdapter } from '../../../packages/shared-types/src/index.ts';
import { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';
import { WorkspaceRuntime } from '../src/server/workspace/workspace-runtime.ts';
import { DaemonEventBus } from '../src/server/daemon/daemon-event-bus.ts';
import { ToolApprovalBroker } from '../src/server/turns/guards/tool-approval-broker.ts';
import { FileLeaseGuard } from '../src/server/turns/guards/file-lease-guard.ts';
import { RunQueueManager } from '../src/server/turns/runtime/run-queue.helper.ts';
import { AgentTurnRunner, type ActiveWorkspaceRunnerView } from '../src/server/turns/agent-turn-runner.ts';

function toWsView(rt: WorkspaceRuntime, workspaceId: string): ActiveWorkspaceRunnerView {
  return {
    workspaceId, workspaceDir: rt.workspaceDir, projectId: rt.projectId, dagRepo: rt.dagRepo,
    turnsRepo: rt.turnsRepo, usageRepo: rt.usageRepo, provRepo: rt.provRepo, keysRepo: rt.keysRepo,
    enclave: rt.enclave, dlpFirewall: rt.dlpFirewall, turnService: rt.turnService,
    scanner: rt.scanner, skillsManager: rt.skillsManager, mcpRegistry: rt.mcpRegistry,
    getWorkspaceSettings: () => rt.workspaceSettingsStore.getSettings(),
    getSettings: () => ({ ...rt.workspaceService.getSettings(), confidenceGateEnabled: false }),
  };
}

test('RunQueueManager queues follow-up turns FIFO and drains steer prompts', () => {
  const q = new RunQueueManager();
  const r1 = q.enqueue('project:ws1:n1', { mode: 'project', nodeId: 'n1', prompt: 'first' });
  const r2 = q.enqueue('project:ws1:n1', { mode: 'project', nodeId: 'n1', prompt: 'second' });
  assert.equal(r1.position, 1);
  assert.equal(r2.position, 2);
  assert.equal(q.shiftNext('project:ws1:n1')?.prompt, 'first');
  assert.equal(q.shiftNext('project:ws1:n1')?.prompt, 'second');
  assert.equal(q.shiftNext('project:ws1:n1'), undefined);
  q.pushSteer('run-1', 'change direction');
  assert.deepEqual(q.drainSteers('run-1'), ['change direction']);
  assert.deepEqual(q.drainSteers('run-1'), []);
});

test('FileLeaseGuard detects cross-run edit conflict and supports proceed, wait, fork_worktree, release, and shell collisions', async () => {
  const bus = new DaemonEventBus();
  const broker = new ToolApprovalBroker(bus);
  const guard = new FileLeaseGuard(broker, bus);
  const c1 = await guard.claimForEdit({ workspaceId: 'ws1', workspaceDir: '/repo', filePath: 'src/app.ts', runId: 'runA', nodeId: 'nodeA' });
  assert.equal(c1.allowed, true);
  assert.equal(c1.action, 'claimed');
  assert.equal(guard.listActiveLeases('ws1').length, 1);

  const p2 = guard.claimForEdit({ workspaceId: 'ws1', workspaceDir: '/repo', filePath: 'src/app.ts', runId: 'runB', nodeId: 'nodeB' });
  const pending = broker.listPending('ws1');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].conflictKind, 'file_lease');
  broker.resolveApprovalAtomic(pending[0].approvalId, { approved: true, action: 'fork_worktree' });
  const c2 = await p2;
  assert.equal(c2.action, 'fork_worktree');
  assert.equal(c2.allowed, false);

  const pWait = guard.claimForEdit({ workspaceId: 'ws1', workspaceDir: '/repo', filePath: 'src/app.ts', runId: 'runC', nodeId: 'nodeC' });
  const pendingWait = broker.listPending('ws1');
  assert.equal(pendingWait.length, 1);
  broker.resolveApprovalAtomic(pendingWait[0].approvalId, { approved: true, action: 'wait' });

  const shellCols = guard.checkShellDiffCollisions({ workspaceId: 'ws1', workspaceDir: '/repo', modifiedPaths: ['src/app.ts', 'src/other.ts'], runId: 'runB', nodeId: 'nodeB' });
  assert.equal(shellCols.length, 1);
  assert.equal(shellCols[0].runId, 'runA');

  guard.releaseRun('runA');
  const waited = await pWait;
  assert.equal(waited.allowed, true);
  assert.equal(waited.action, 'wait');
  assert.equal(guard.listActiveLeases('ws1')[0]?.runId, 'runC');

  guard.releaseRun('runC');
  const c3 = await guard.claimForEdit({ workspaceId: 'ws1', workspaceDir: '/repo', filePath: 'src/app.ts', runId: 'runB', nodeId: 'nodeB' });
  assert.equal(c3.allowed, true);
});

test('AgentTurnRunner enforces queue, steer, reject, multi-workspace scope keys, and bus lifecycle events', async () => {
  const root = mkdtempSync(join(tmpdir(), 'matrix-p1-t4-'));
  const dirA = join(root, 'ws-a'), dirB = join(root, 'ws-b');
  mkdirSync(dirA); mkdirSync(dirB);
  const reg = new GlobalRegistryService({ globalDbPath: join(root, 'global.db') });
  const rtA = new WorkspaceRuntime({ workspaceDir: dirA, seedDemo: false, globalVault: reg.vault, getGlobalSettings: () => reg.settings.getGlobalSettings() });
  const rtB = new WorkspaceRuntime({ workspaceDir: dirB, seedDemo: false, globalVault: reg.vault, getGlobalSettings: () => reg.settings.getGlobalSettings() });
  const bus = new DaemonEventBus();
  const broker = new ToolApprovalBroker(bus);
  const leaseGuard = new FileLeaseGuard(broker, bus);
  try {
    const nodeA = rtA.projectGraph.createConversationNode(rtA.dagRepo, rtA.projectId, { title: 'A', phase: 'BUILD', provider: 'ollama', modelId: 'qwen2.5:7b', nodeType: 'ROOT', role: 'coder' }, rtA.turnsRepo).node;
    const nodeB = rtB.projectGraph.createConversationNode(rtB.dagRepo, rtB.projectId, { title: 'B', phase: 'BUILD', provider: 'ollama', modelId: 'qwen2.5:7b', nodeType: 'ROOT', role: 'coder' }, rtB.turnsRepo).node;
    const seenPrompts: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });
    const runner = new AgentTurnRunner({
      globalRegistry: reg, approvalBroker: broker, eventBus: bus, fileLeaseGuard: leaseGuard,
      getActiveWorkspace: () => toWsView(rtA, 'ws-a'),
      getWorkspaceById: (id) => (id === 'ws-b' ? toWsView(rtB, 'ws-b') : toWsView(rtA, 'ws-a')),
    });
    const fakeAdapter: LLMProviderAdapter = {
      id: 'ollama',
      async *chatStream(req) {
        const lastUser = [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
        seenPrompts.push(lastUser);
        if (seenPrompts.length === 1) await firstGate;
        yield { type: 'text', text: `ack:${lastUser}` };
        yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 3, cachedReadTokens: 0, cachedWriteTokens: 0, reasoningTokens: 0, totalTokens: 8, exactCostUsd: 0 } };
      },
    } as LLMProviderAdapter;
    (runner as unknown as { resolveAdapter: () => Promise<{ adapter: LLMProviderAdapter; apiKeyId: null }> }).resolveAdapter = async () => ({ adapter: fakeAdapter, apiKeyId: null });

    const r1 = await runner.startTurn({ mode: 'project', workspaceId: 'ws-a', nodeId: nodeA.id, prompt: 'initial task', confidencePct: 100 });
    assert.equal(r1.status, 'STARTED');
    assert.equal(runner.getActiveRunId(`project:ws-a:${nodeA.id}`), r1.runId);
    assert.equal(runner.getActiveRunId(`project:${nodeA.id}`), r1.runId);

    // Different workspace with its own turn starts concurrently without colliding on queue
    const rB = await runner.startTurn({ mode: 'project', workspaceId: 'ws-b', nodeId: nodeB.id, prompt: 'ws-b task', confidencePct: 100 });
    assert.equal(rB.status, 'STARTED');

    await assert.rejects(() => runner.startTurn({ mode: 'project', workspaceId: 'ws-a', nodeId: nodeA.id, prompt: 'blocked', concurrencyMode: 'reject' }), /already running|busy/i);
    const steered = await runner.startTurn({ mode: 'project', workspaceId: 'ws-a', nodeId: nodeA.id, prompt: 'steer hint', concurrencyMode: 'steer' });
    assert.equal(steered.status, 'STEERED');
    assert.equal(steered.runId, r1.runId);

    const queued = await runner.startTurn({ mode: 'project', workspaceId: 'ws-a', nodeId: nodeA.id, prompt: 'queued follow-up', concurrencyMode: 'queue', confidencePct: 100 });
    assert.equal(queued.status, 'QUEUED');
    assert.equal(queued.queuePosition, 1);

    releaseFirst();
    const deadline = Date.now() + 4000;
    while ((!seenPrompts.includes('steer hint') || !seenPrompts.includes('queued follow-up')) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(seenPrompts.includes('steer hint'), `Expected steer prompt in ${JSON.stringify(seenPrompts)}`);
    assert.ok(seenPrompts.includes('queued follow-up'), `Expected queued prompt in ${JSON.stringify(seenPrompts)}`);
    await new Promise((r) => setTimeout(r, 50));
    const topics = bus.recent(20).map((e) => e.topic);
    assert.ok(topics.includes('turn.started'));
    assert.ok(topics.includes('turn.completed'));
  } finally {
    rtA.close(); rtB.close(); reg.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('AgentTurnRunner tool execution claims file leases and checks shell diff collisions in shared-tree mode', async () => {
  const root = mkdtempSync(join(tmpdir(), 'matrix-p1-t4-lease-'));
  const dir = join(root, 'ws');
  mkdirSync(dir);
  writeFileSync(join(dir, 'shared.ts'), 'export const x = 1;\n', 'utf8');
  const reg = new GlobalRegistryService({ globalDbPath: join(root, 'global.db') });
  const rt = new WorkspaceRuntime({ workspaceDir: dir, seedDemo: false, globalVault: reg.vault, getGlobalSettings: () => reg.settings.getGlobalSettings() });
  rt.workspaceSettingsStore.updateSettings({ preset: 'autonomous' });
  const bus = new DaemonEventBus();
  const broker = new ToolApprovalBroker(bus);
  const guard = new FileLeaseGuard(broker, bus);
  try {
    const n1 = rt.projectGraph.createConversationNode(rt.dagRepo, rt.projectId, { title: 'N1', phase: 'BUILD', provider: 'ollama', modelId: 'qwen2.5:7b', nodeType: 'ROOT', role: 'coder' }, rt.turnsRepo).node;
    await guard.claimForEdit({ workspaceId: 'ws1', workspaceDir: dir, filePath: 'shared.ts', runId: 'other-run', nodeId: 'other-node' });
    const runner = new AgentTurnRunner({
      globalRegistry: reg, approvalBroker: broker, eventBus: bus, fileLeaseGuard: guard,
      getActiveWorkspace: () => toWsView(rt, 'ws1'),
    });
    let step = 0;
    const toolAdapter: LLMProviderAdapter = {
      id: 'ollama',
      async *chatStream() {
        step++;
        if (step === 1) yield { type: 'tool_call', toolCall: { id: 'c1', name: 'edit_file', arguments: { filePath: 'shared.ts', oldText: 'x = 1', newText: 'x = 2' } } };
        else if (step === 2) yield { type: 'tool_call', toolCall: { id: 'c2', name: 'run_shell', arguments: { command: 'node -e "require(\'fs\').appendFileSync(\'shared.ts\', \'// sh\\n\')"' } } };
        else yield { type: 'text', text: 'done' };
      },
    } as LLMProviderAdapter;
    (runner as unknown as { resolveAdapter: () => Promise<{ adapter: LLMProviderAdapter; apiKeyId: null }> }).resolveAdapter = async () => ({ adapter: toolAdapter, apiKeyId: null });
    const started = await runner.startTurn({ mode: 'project', workspaceId: 'ws1', nodeId: n1.id, prompt: 'edit shared.ts', confidencePct: 100 });
    const deadline = Date.now() + 3000;
    while (broker.listPending('ws1').length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 15));
    const pending = broker.listPending('ws1');
    assert.equal(pending.length, 1);
    assert.equal(pending[0].conflictKind, 'file_lease');
    broker.resolveApprovalAtomic(pending[0].approvalId, { approved: true, action: 'proceed' });
    const events: string[] = [];
    await new Promise<void>((resolve) => {
      runner.subscribe(started.runId!, (e) => { events.push(e.eventType); if (e.eventType === 'turn_completed' || e.eventType === 'turn_error') resolve(); });
    });
    assert.ok(events.includes('turn_completed'));
    assert.ok(bus.recent(20, ['file_lease.shell_collision']).length >= 1);
  } finally {
    rt.close(); reg.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
