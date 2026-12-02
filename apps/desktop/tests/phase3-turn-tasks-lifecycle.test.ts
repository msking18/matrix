/**
 * @fileoverview TDD tests for Phase 3 Task 3: Live Turn Lifecycle — `<turn_context>` task
 * prefix-cache safety, mid-run user task edit sync, and dangling `in_progress` auto-reconcile.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DaemonEventBus, type MatrixEvent } from '../src/server/daemon/daemon-event-bus.ts';
import { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';
import { AgentTurnRunner } from '../src/server/turns/agent-turn-runner.ts';
import { buildAgentMessages } from '../src/server/turns/agent-turn-fallback.ts';
import { formatTaskTurnContext, injectMidTurnTaskEdits, reconcileTurnTasksOnEnd, TaskMutationTracker } from '../src/server/turns/turn-tasks-sync.helper.ts';
import { toWorkspaceRunnerView } from '../src/server/workspace/bootstrap-pool.helper.ts';
import { WorkspaceRuntime } from '../src/server/workspace/workspace-runtime.ts';

const safeRm = (d: string) => { try { rmSync(d, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch { /* win lock */ } };
const sse = (obj: Record<string, unknown>) => new Response(`data: ${JSON.stringify(obj)}\n\ndata: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });

function setupProjectEnv(dir: string) {
  const gReg = new GlobalRegistryService({ globalDbPath: join(dir, 'global.db') });
  gReg.vault.keysRepo.upsertKey({ id: 'k1', provider: 'openai', label: 'K1', encryptedKey: gReg.vault.enclave.encryptSecret('sk-live-test-key-1234'), keyHint: '...1234', alertThresholdPct: 0.8, hardStopOnLimit: true, status: 'ACTIVE', createdAt: new Date().toISOString() });
  const wsDir = join(dir, 'ws');
  const rt = new WorkspaceRuntime({ workspaceDir: wsDir, masterPassphrase: 'p3-t3-secret', seedDemo: false, globalVault: gReg.vault });
  const node = rt.projectGraph.createConversationNode(rt.dagRepo, rt.projectId, { title: 'Task Node', phase: 'EXECUTE', provider: 'openai', modelId: 'gpt-4.1', nodeType: 'ROOT', role: 'coder' }).node;
  const wsId = gReg.syncWorkspaceOpened(rt.workspaceDir, 'WS', 'git').workspaceId;
  return { gReg, rt, node, wsId, scopeKey: `project:${wsId}:${node.id}` };
}

function runAndWait(runner: AgentTurnRunner, input: Parameters<AgentTurnRunner['startTurn']>[0], onStarted?: (runId: string) => void) {
  return (async () => {
    const started = await runner.startTurn(input);
    const evts: Array<{ eventType: string; payload: Record<string, unknown> }> = [];
    await new Promise<void>((res) => {
      runner.subscribe(started.runId!, (e) => {
        evts.push(e as { eventType: string; payload: Record<string, unknown> });
        if (e.eventType === 'turn_completed' || e.eventType === 'turn_error' || e.eventType === 'turn_aborted') res();
      });
      onStarted?.(started.runId!);
    });
    return evts;
  })();
}

describe('Phase 3 Task 3: Live Turn Lifecycle & <turn_context> Task Sync', () => {
  it('1. keeps messages[0] byte-identical (0 vs 5 tasks) and places active tasks strictly inside <turn_context>', () => {
    const m0 = buildAgentMessages({ mode: 'project', prompt: 'Ship feature' }, [], { workspaceDir: '/repo' });
    const tasks = [
      { id: 't1', title: 'Write schema', status: 'completed', isReady: false, blockedBy: [] },
      { id: 't2', title: 'Implement API', status: 'in_progress', isReady: false, blockedBy: ['t1'] },
      { id: 't3', title: 'Write tests', status: 'pending', isReady: true, blockedBy: ['t1'] },
      { id: 't4', title: 'Deploy', status: 'blocked', isReady: false, blockedBy: ['t2'] },
      { id: 't5', title: 'Old step', status: 'skipped', isReady: false, blockedBy: [] },
    ];
    const m5 = buildAgentMessages({ mode: 'project', prompt: 'Ship feature' }, [], { workspaceDir: '/repo', activeTasks: tasks });
    assert.equal(m5[0]!.content, m0[0]!.content);
    const userText = m5.at(-1)!.content;
    assert.match(userText, /^<turn_context>[\s\S]*Implement API[\s\S]*Write tests[\s\S]*Deploy[\s\S]*<\/turn_context>\n\nShip feature$/);
    assert.ok(formatTaskTurnContext(Array.from({ length: 40 }, (_, i) => ({ id: `x-${i}`, title: `Long task title ${i} `.repeat(4), status: 'pending' })), 400).length <= 400);
  });

  it('2. injects mid-run user task edits as <turn_context> user delta before Step 2 without mutating messages[0]', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p3-t3-mid-'));
    const { gReg, rt, node, wsId, scopeKey } = setupProjectEnv(dir);
    try {
      const tracker = new TaskMutationTracker();
      const seenBodies: Array<{ messages: Array<{ role: string; content: string }> }> = [];
      let step = 0;
      const runner = new AgentTurnRunner({
        globalRegistry: gReg, taskMutationTracker: tracker,
        getActiveWorkspace: () => toWorkspaceRunnerView(rt, gReg, wsId),
        fetchFn: async (_u, init) => {
          const body = JSON.parse(String(init?.body || '{}')) as { messages: Array<{ role: string; content: string }> };
          seenBodies.push(body);
          step += 1;
          if (step === 1) {
            tracker.recordUserEdit(scopeKey, 'Added "Run smoke tests" and skipped "Legacy step"');
            rt.tasksRepo.setTasks({ projectId: rt.projectId, nodeId: node.id, tasks: [{ id: 'u1', title: 'Run smoke tests', status: 'pending' }] });
            return sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'list_tasks', arguments: '{}' } }] } }] });
          }
          return sse({ choices: [{ delta: { content: 'All synced.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } });
        },
      });
      const evts = await runAndWait(runner, { mode: 'project', workspaceId: wsId, nodeId: node.id, prompt: 'Do work', confidencePct: 99 });
      assert.equal(seenBodies.length, 2);
      assert.equal(seenBodies[1]!.messages[0]!.content, seenBodies[0]!.messages[0]!.content);
      const deltaMsg = seenBodies[1]!.messages.find((m, idx) => idx > 1 && m.role === 'user' && m.content.includes('<turn_context>'));
      assert.ok(deltaMsg, 'Expected mid-turn <turn_context> user delta message before Step 2');
      assert.match(deltaMsg!.content, /Added "Run smoke tests" and skipped "Legacy step"/);
      assert.match(deltaMsg!.content, /Run smoke tests/);
      assert.ok(evts.some((e) => e.eventType === 'turn_completed'));

      const unitMsgs: Array<{ role: 'user'; content: string }> = [];
      tracker.recordUserEdit('k', 'Updated title');
      assert.equal(injectMidTurnTaskEdits({ tracker, scopeKey: 'k', messages: unitMsgs }), 1);
      assert.equal(injectMidTurnTaskEdits({ tracker, scopeKey: 'k', messages: unitMsgs }), 0);
    } finally { rt.close(); gReg.close(); safeRm(dir); }
  });

  it('3. auto-reconciles dangling in_progress tasks to pending on finish, error, and abort in Project & Impromptu modes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p3-t3-rec-'));
    const { gReg, rt, node, wsId, scopeKey } = setupProjectEnv(dir);
    try {
      const bus = new DaemonEventBus();
      const busEvents: MatrixEvent[] = [];
      bus.subscribe(['task.updated'], (e) => busEvents.push(e));
      let modeCase: 'finish' | 'error' | 'abort' = 'finish';
      const runner = new AgentTurnRunner({
        globalRegistry: gReg, eventBus: bus,
        getActiveWorkspace: () => toWorkspaceRunnerView(rt, gReg, wsId),
        fetchFn: (_u, init) => {
          if (modeCase === 'error') return Promise.reject(new Error('Network down'));
          if (modeCase === 'abort') return new Promise((_res, rej) => { init?.signal?.addEventListener('abort', () => rej(Object.assign(new Error('Aborted'), { name: 'AbortError' }))); });
          return Promise.resolve(sse({ choices: [{ delta: { content: 'Done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 } }));
        },
      });
      const resetProjTask = () => rt.tasksRepo.setTasks({ projectId: rt.projectId, nodeId: node.id, tasks: [{ id: 'p1', title: 'Halfway work', status: 'in_progress' }] });

      const termByCase = { finish: 'turn_completed', error: 'turn_error', abort: 'turn_aborted' } as const;
      for (const c of ['finish', 'error', 'abort'] as const) {
        modeCase = c;
        busEvents.length = 0;
        resetProjTask();
        const evts = await runAndWait(
          runner,
          { mode: 'project', workspaceId: wsId, nodeId: node.id, prompt: `Run ${c}`, confidencePct: 99 },
          c === 'abort' ? (runId) => setTimeout(() => runner.abortRun(runId), 20) : undefined,
        );
        const list = rt.tasksRepo.listTasks({ projectId: rt.projectId, nodeId: node.id });
        assert.equal(list[0]!.status, 'pending', `project ${c} must reconcile in_progress -> pending`);
        const taskIdx = evts.findIndex((e) => e.eventType === 'status' && e.payload.state === 'TASK_LIST_UPDATED' && e.payload.scopeKey === scopeKey);
        const termIdx = evts.findIndex((e) => e.eventType === termByCase[c]);
        assert.ok(taskIdx >= 0 && termIdx > taskIdx, `project ${c}: TASK_LIST_UPDATED (${taskIdx}) must arrive before ${termByCase[c]} (${termIdx})`);
        assert.ok(busEvents.some((e) => e.topic === 'task.updated' && e.workspaceId === wsId && e.payload.scopeKey === scopeKey));
      }

      const conv = gReg.impromptu.create({ title: 'Imp Rec', provider: 'openai', modelId: 'gpt-4.1' });
      for (const c of ['finish', 'error', 'abort'] as const) {
        modeCase = c;
        busEvents.length = 0;
        gReg.impromptu.tasks.setTasks(conv.id, [{ id: 'i1', title: 'Checklist active', status: 'in_progress' }]);
        const evts = await runAndWait(
          runner,
          { mode: 'impromptu', conversationId: conv.id, prompt: `Imp ${c}`, confidencePct: 99 },
          c === 'abort' ? (runId) => setTimeout(() => runner.abortRun(runId), 20) : undefined,
        );
        assert.equal(gReg.impromptu.tasks.list(conv.id)[0]!.status, 'pending', `impromptu ${c} must reconcile -> pending`);
        const taskIdx = evts.findIndex((e) => e.eventType === 'status' && e.payload.state === 'TASK_LIST_UPDATED' && e.payload.scopeKey === `impromptu:${conv.id}`);
        const termIdx = evts.findIndex((e) => e.eventType === termByCase[c]);
        assert.ok(taskIdx >= 0 && termIdx > taskIdx, `impromptu ${c}: TASK_LIST_UPDATED (${taskIdx}) must arrive before ${termByCase[c]} (${termIdx})`);
        assert.ok(busEvents.some((e) => e.topic === 'task.updated' && e.payload.scopeKey === `impromptu:${conv.id}`));
      }
    } finally { rt.close(); gReg.close(); safeRm(dir); }
  });

  it('4. reconciles dangling in_progress tasks on pre-turn confidence gate skip and honors explicit workspaceId', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p3-t3-gate-'));
    const { gReg, rt, node, wsId, scopeKey } = setupProjectEnv(dir);
    try {
      const bus = new DaemonEventBus();
      const busEvents: MatrixEvent[] = [];
      bus.subscribe(['task.updated'], (e) => busEvents.push(e));
      const runner = new AgentTurnRunner({ globalRegistry: gReg, eventBus: bus, getActiveWorkspace: () => toWorkspaceRunnerView(rt, gReg, wsId) });
      rt.tasksRepo.setTasks({ projectId: rt.projectId, nodeId: node.id, tasks: [{ id: 'g1', title: 'Gate pending task', status: 'in_progress' }] });
      const res = await runner.startTurn({ mode: 'project', workspaceId: wsId, nodeId: node.id, prompt: 'Low conf', confidencePct: 40 });
      assert.equal(res.status, 'CLARIFICATION_REQUIRED');
      assert.equal(rt.tasksRepo.listTasks({ projectId: rt.projectId, nodeId: node.id })[0]!.status, 'pending');
      assert.ok(busEvents.some((e) => e.topic === 'task.updated' && e.workspaceId === wsId && e.payload.scopeKey === scopeKey));

      busEvents.length = 0;
      rt.tasksRepo.setTasks({ projectId: rt.projectId, nodeId: node.id, tasks: [{ id: 'g2', title: 'Explicit wsId', status: 'in_progress' }] });
      reconcileTurnTasksOnEnd({ mode: 'project', ws: { tasksRepo: rt.tasksRepo }, workspaceId: 'ws-explicit', projectId: rt.projectId, nodeId: node.id, scopeKey, eventBus: bus });
      assert.equal(busEvents[0]?.workspaceId, 'ws-explicit');
    } finally { rt.close(); gReg.close(); safeRm(dir); }
  });
});
