/**
 * @fileoverview TDD tests for Phase 3 Task 4: `agentTasks:*` IPC/preload contracts,
 * `TaskMutationTracker` + `DaemonEventBus` sync, and branch/handoff/arena/promote cloning.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ALLOWED_DESKTOP_IPC_CHANNELS } from '../src/preload/preload-bridge.ts';
import type { AgentTaskView } from '../src/ipc/agent-tasks-contracts.ts';
import type { MatrixEvent } from '../src/server/daemon/daemon-event-bus.ts';
import { bootstrapWorkspaceControlPlane } from '../src/server/workspace/workspace-bootstrap.ts';

const safeRm = (d: string) => { try { rmSync(d, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch { /* win lock */ } };

async function makeControlPlane(dir: string, wsName = 'ws-main') {
  const wsDir = join(dir, wsName);
  mkdirSync(wsDir, { recursive: true });
  return bootstrapWorkspaceControlPlane({
    workspaceDir: wsDir,
    globalDbPath: join(dir, 'global.db'),
    masterPassphrase: 'p3-t4-secret',
    enableLiveHardware: false,
    seedDemo: false,
    agMemoryDataDir: join(dir, 'agmem'),
  });
}

describe('Phase 3 Task 4: agentTasks:* IPC, Preload & Branch/Handoff/Arena/Promote Cloning', () => {
  it('1. exposes agentTasks:* on preload/router, tracks user edits + DaemonEventBus, and avoids tasks:* collision', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p3-t4-ipc-'));
    const cp = await makeControlPlane(dir);
    try {
      const agentChannels = [
        'agentTasks:list', 'agentTasks:set', 'agentTasks:create', 'agentTasks:update',
        'agentTasks:reorder', 'agentTasks:delete', 'agentTasks:cloneForBranch',
      ] as const;
      for (const ch of agentChannels) assert.equal(ALLOWED_DESKTOP_IPC_CHANNELS.has(ch), true, `${ch} allowlisted`);
      for (const ch of ['tasks:list', 'tasks:get', 'tasks:kill', 'tasks:clear'] as const) {
        assert.equal(ALLOWED_DESKTOP_IPC_CHANNELS.has(ch), true, `${ch} preserved`);
      }

      const busEvents: MatrixEvent[] = [];
      cp.eventBus.subscribe(['task.updated'], (e) => busEvents.push(e));
      const createdNode = await cp.router.handle('conversation:createNode', { title: 'Root Chat', phase: 'EXECUTE' });
      const nodeId = createdNode.node.id;
      const wsId = cp.globalRegistry.resolveWorkspaceId(cp.workspaceDir)!;
      const projScope = `project:${wsId}:${nodeId}`;

      const setRes = await cp.router.handle('agentTasks:set', {
        mode: 'project', workspaceId: wsId, nodeId,
        tasks: [{ id: 'p1', title: 'Design API', status: 'pending' }, { id: 'p2', title: 'Write tests', status: 'pending', blockedBy: ['p1'] }],
      });
      assert.equal(setRes.tasks.length, 2);
      assert.equal(setRes.tasks[0]!.mode, 'project');
      assert.equal(setRes.tasks[1]!.isReady, false);

      const created = await cp.router.handle('agentTasks:create', {
        mode: 'project', workspaceId: wsId, nodeId, task: { title: 'Verify build' },
      });
      assert.equal(created.task.title, 'Verify build');

      const updated = await cp.router.handle('agentTasks:update', {
        mode: 'project', workspaceId: wsId, taskId: 'p1', patch: { status: 'completed', resultSummary: 'Spec done' },
      });
      assert.equal(updated.task.status, 'completed');
      assert.equal(updated.tasks.find((t: AgentTaskView) => t.id === 'p2')?.isReady, true);

      const reordered = await cp.router.handle('agentTasks:reorder', {
        mode: 'project', workspaceId: wsId, nodeId, orderedIds: [created.task.id, 'p2', 'p1'],
      });
      assert.deepEqual(reordered.tasks.map((t: AgentTaskView) => t.id), [created.task.id, 'p2', 'p1']);

      const deleted = await cp.router.handle('agentTasks:delete', { mode: 'project', workspaceId: wsId, taskId: created.task.id });
      assert.equal(deleted.deleted, true);
      const listed = await cp.router.handle('agentTasks:list', { mode: 'project', workspaceId: wsId, nodeId });
      assert.equal(listed.tasks.length, 2);

      const projEdits = cp.taskMutationTracker.consumeUserEdits(projScope);
      assert.equal(projEdits.length, 5);
      assert.ok(busEvents.filter((e) => e.workspaceId === wsId && e.payload.scopeKey === projScope).length >= 5);

      const bgTasks = await cp.router.handle('tasks:list', undefined);
      assert.deepEqual(bgTasks, { tasks: [] });

      const { conversation } = await cp.router.handle('quickChat:create', { title: 'Scratchpad' });
      const impScope = `quick_chat:${conversation.id}`;
      await cp.router.handle('agentTasks:set', { mode: 'quick_chat', conversationId: conversation.id, tasks: [{ id: 'i1', title: 'Step A' }] });
      const impCreated = await cp.router.handle('agentTasks:create', { mode: 'quick_chat', conversationId: conversation.id, task: { title: 'Step B' } });
      await cp.router.handle('agentTasks:update', { mode: 'quick_chat', conversationId: conversation.id, taskId: 'i1', patch: { status: 'completed' } });
      const impReordered = await cp.router.handle('agentTasks:reorder', { mode: 'quick_chat', conversationId: conversation.id, orderedIds: [impCreated.task.id, 'i1'] });
      assert.deepEqual(impReordered.tasks.map((t: AgentTaskView) => t.id), [impCreated.task.id, 'i1']);
      assert.equal(impReordered.tasks[0]!.mode, 'quick_chat');
      await cp.router.handle('agentTasks:delete', { mode: 'quick_chat', conversationId: conversation.id, taskId: impCreated.task.id });
      const impList = await cp.router.handle('agentTasks:list', { mode: 'quick_chat', conversationId: conversation.id });
      assert.equal(impList.tasks.length, 1);
      assert.equal(cp.taskMutationTracker.consumeUserEdits(impScope).length, 5);
      assert.ok(busEvents.some((e) => e.payload.mode === 'quick_chat' && e.payload.scopeKey === impScope));
    } finally { cp.close(); safeRm(dir); }
  });

  it('2. clones incomplete tasks across forkNode, createNode, hotSwapNodeModel, forkArena, and quickChat:promoteToProject in isolation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p3-t4-clone-'));
    const cp = await makeControlPlane(dir);
    try {
      const wsId = cp.globalRegistry.resolveWorkspaceId(cp.workspaceDir)!;
      const src = await cp.router.handle('conversation:createNode', { title: 'Parent Node', phase: 'EXECUTE' });
      const srcId = src.node.id;
      await cp.router.handle('agentTasks:set', {
        mode: 'project', workspaceId: wsId, nodeId: srcId,
        tasks: [
          { id: 'done-1', title: 'Already done', status: 'completed' },
          { id: 'act-1', title: 'Active work', status: 'in_progress' },
          { id: 'pend-1', title: 'Follow up', status: 'pending', blockedBy: ['act-1'] },
        ],
      });

      const assertCloned = async (targetNodeId: string, expectedKind: string) => {
        const { tasks } = await cp.router.handle('agentTasks:list', { mode: 'project', workspaceId: wsId, nodeId: targetNodeId });
        assert.equal(tasks.length, 2, `${targetNodeId} should receive only incomplete tasks`);
        assert.equal(tasks[0]!.title, 'Active work');
        assert.equal(tasks[0]!.status, 'pending');
        assert.equal(tasks[0]!.sourceKind, expectedKind);
        assert.equal(tasks[0]!.sourceId, 'act-1');
        assert.notEqual(tasks[0]!.id, 'act-1');
        assert.deepEqual(tasks[1]!.blockedBy, [tasks[0]!.id]);
        return tasks;
      };

      const forked = await cp.router.handle('conversation:forkNode', { sourceNodeId: srcId, title: 'Forked Branch' });
      const forkedTasks = await assertCloned(forked.node.id, 'branch_clone');

      const child = await cp.router.handle('conversation:createNode', { title: 'Child Node', parentNodeId: srcId });
      await assertCloned(child.node.id, 'branch_clone');

      const hotSwapped = await cp.router.handle('dag:hotSwapNodeModel', {
        workspaceId: wsId, sourceNodeId: srcId, nextProvider: 'openai', nextModelId: 'gpt-4.1', reason: 'Switch model', nextMicroTask: 'Continue',
      });
      await assertCloned(hotSwapped.newNodeId, 'branch_clone');

      const arena = await cp.router.handle('dag:forkArena', {
        workspaceId: wsId, parentNodeId: srcId,
        contenders: [{ provider: 'openai', modelId: 'gpt-4.1' }, { provider: 'gemini', modelId: 'gemini-2.5-pro' }],
      });
      assert.equal(arena.forkedNodeIds.length, 2);
      for (const contenderId of arena.forkedNodeIds) await assertCloned(contenderId, 'branch_clone');

      await cp.router.handle('agentTasks:update', {
        mode: 'project', workspaceId: wsId, taskId: forkedTasks[0]!.id, patch: { status: 'completed', title: 'Mutated on fork' },
      });
      const srcAfter = await cp.router.handle('agentTasks:list', { mode: 'project', workspaceId: wsId, nodeId: srcId });
      assert.equal(srcAfter.tasks.find((t: AgentTaskView) => t.id === 'act-1')?.status, 'in_progress');
      assert.equal(srcAfter.tasks.find((t: AgentTaskView) => t.id === 'act-1')?.title, 'Active work');

      await assert.rejects(() => cp.router.handle('agentTasks:update', { mode: 'project', workspaceId: wsId, nodeId: forked.node.id, taskId: 'act-1', patch: { title: 'X' } }), /another conversation node/);
      await assert.rejects(() => cp.router.handle('agentTasks:delete', { mode: 'project', workspaceId: wsId, nodeId: forked.node.id, taskId: 'act-1' }), /another project or conversation node/);
      await assert.rejects(() => cp.router.handle('agentTasks:cloneForBranch', { workspaceId: wsId, sourceNodeId: srcId, targetNodeId: srcId }), /different/);
      await assert.rejects(() => cp.router.handle('agentTasks:update', { mode: 'project', workspaceId: wsId, taskId: 'act-1', title: '   ' }), /empty/);
      await assert.rejects(() => cp.router.handle('agentTasks:set', { mode: 'project', workspaceId: wsId, nodeId: srcId, tasks: [{ title: '  ' }] }), /empty/);
      await assert.rejects(() => cp.router.handle('agentTasks:list', { mode: 'project', workspaceId: wsId, scope: 'node' }), /requires nodeId/);

      const { conversation } = await cp.router.handle('quickChat:create', { title: 'Promote Chat' });
      await cp.router.handle('agentTasks:set', {
        mode: 'quick_chat', conversationId: conversation.id,
        tasks: [
          { id: 'imp-done', title: 'Finished', status: 'completed' },
          { id: 'imp-act', title: 'Build UI', status: 'in_progress' },
          { id: 'imp-pend', title: 'Ship tests', status: 'pending' },
        ],
      });
      const promoteDir = join(dir, 'promoted-ws');
      mkdirSync(promoteDir, { recursive: true });
      const promoted = await cp.router.handle('quickChat:promoteToProject', {
        conversationId: conversation.id, mode: 'LOCAL', path: promoteDir, title: 'Promoted Epic',
      });
      const promotedTasks = await cp.router.handle('agentTasks:list', { mode: 'project', nodeId: promoted.nodeId });
      assert.equal(promotedTasks.tasks.length, 2);
      assert.equal(promotedTasks.tasks[0]!.title, 'Build UI');
      assert.equal(promotedTasks.tasks[0]!.status, 'pending');
      assert.equal(promotedTasks.tasks[0]!.sourceKind, 'quick_chat_promote');
      assert.equal(promotedTasks.tasks[0]!.sourceId, 'imp-act');

      await cp.router.handle('agentTasks:update', {
        mode: 'project', taskId: promotedTasks.tasks[0]!.id, patch: { status: 'completed', title: 'Changed in project' },
      });
      const impAfter = await cp.router.handle('agentTasks:list', { mode: 'quick_chat', conversationId: conversation.id });
      assert.equal(impAfter.tasks.find((t: AgentTaskView) => t.id === 'imp-act')?.status, 'in_progress');
      assert.equal(impAfter.tasks.find((t: AgentTaskView) => t.id === 'imp-act')?.title, 'Build UI');
    } finally { cp.close(); safeRm(dir); }
  });
});
