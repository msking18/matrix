/**
 * @fileoverview TDD tests for Phase 3 Task 2: Agent Task Tools (`set_tasks`, `update_task`,
 * `list_tasks`) in Project & Quick Chat modes and static prompt guidance in `buildAgentMessages`.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DlpSecretFirewall } from '../../../packages/security-vault/src/index.ts';
import { DaemonEventBus, type MatrixEvent } from '../src/server/daemon/daemon-event-bus.ts';
import { QuickChatStore } from '../src/server/registry/quick-chat-store.ts';
import { executeAgentTool, getModeToolDefinitions, type ToolExecContext } from '../src/server/turns/tools/agent-tools-executor.ts';
import { TASK_TOOL_GUIDE } from '../src/server/turns/tools/agent-tools-tasks.helper.ts';
import { buildAgentMessages } from '../src/server/turns/agent-turn-fallback.ts';
import { WorkspaceRuntime } from '../src/server/workspace/workspace-runtime.ts';

const withTempDir = async (prefix: string, fn: (dir: string) => Promise<void> | void): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try { await fn(dir); } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
};

describe('Phase 3 Task 2: Agent Task Tools & Static Prompt Guidance', () => {
  it('1. getModeToolDefinitions exposes full graph tools in project mode and checklist-only in quick chat mode', () => {
    const proj = new Map(getModeToolDefinitions('project').map((t) => [t.name, t]));
    const imp = new Map(getModeToolDefinitions('quick_chat').map((t) => [t.name, t]));
    for (const name of ['set_tasks', 'update_task', 'list_tasks']) {
      assert.ok(proj.has(name), `project missing ${name}`);
      assert.ok(imp.has(name), `quick chat missing ${name}`);
    }
    const pSetProps = ((proj.get('set_tasks')!.parametersSchema.properties as Record<string, any>).tasks.items.properties) as Record<string, unknown>;
    const pUpdProps = proj.get('update_task')!.parametersSchema.properties as Record<string, unknown>;
    const pListProps = proj.get('list_tasks')!.parametersSchema.properties as Record<string, unknown>;
    for (const k of ['parentTaskId', 'blockedBy', 'ownerKind', 'ownerId']) {
      assert.ok(k in pSetProps, `project set_tasks missing ${k}`);
      assert.ok(k in pUpdProps, `project update_task missing ${k}`);
    }
    assert.ok('scope' in pListProps);

    const iSetProps = ((imp.get('set_tasks')!.parametersSchema.properties as Record<string, any>).tasks.items.properties) as Record<string, unknown>;
    const iUpdProps = imp.get('update_task')!.parametersSchema.properties as Record<string, unknown>;
    const iListProps = imp.get('list_tasks')!.parametersSchema.properties as Record<string, unknown>;
    for (const k of ['parentTaskId', 'blockedBy', 'ownerKind', 'ownerId']) {
      assert.equal(k in iSetProps, false, `quick chat set_tasks must not expose ${k}`);
      assert.equal(k in iUpdProps, false, `quick chat update_task must not expose ${k}`);
    }
    assert.equal('scope' in iListProps, false);
  });

  it('2a. project mode executes set_tasks, update_task, list_tasks with isReady, DLP scrub, statuses, and DaemonEventBus', () => withTempDir('matrix-p3-t2-proj-', async (ws) => {
    const rt = new WorkspaceRuntime({ workspaceDir: ws, masterPassphrase: 'p3-t2-secret', seedDemo: false });
    try {
      const statuses: Array<Record<string, unknown>> = [];
      const busEvents: MatrixEvent[] = [];
      const bus = new DaemonEventBus();
      bus.subscribe(['task.updated'], (e) => busEvents.push(e));
      const secret = 'ghp_1234567890abcdefghij123456';
      const ctx: ToolExecContext = {
        mode: 'project', workspaceDir: ws, workspaceId: 'ws-1', projectId: rt.projectId, nodeId: 'node-a',
        tasksRepo: rt.tasksRepo, dlpFirewall: rt.dlpFirewall, eventBus: bus, emitStatus: (p) => statuses.push(p),
      };

      const setRes = JSON.parse((await executeAgentTool(ctx, {
        id: 't1', name: 'set_tasks',
        arguments: {
          tasks: [
            { id: 'task-1', title: 'Build API', status: 'pending', ownerKind: 'node', ownerId: 'node-a' },
            { id: 'task-2', parentTaskId: 'task-1', title: `Verify ${secret}`, blockedBy: ['task-1'], ownerKind: 'subagent', ownerId: 'sub-9' },
          ],
        },
      })).output) as { ok: boolean; tasks: Array<{ id: string; isReady: boolean; blockedBy: string[]; parentTaskId: string | null }> };
      assert.equal(setRes.ok, true);
      assert.equal(setRes.tasks[0]!.isReady, true);
      assert.equal(setRes.tasks[1]!.isReady, false);
      assert.equal(setRes.tasks[1]!.parentTaskId, 'task-1');
      assert.doesNotMatch(JSON.stringify(setRes), new RegExp(secret));
      assert.match(JSON.stringify(setRes), /\[REDACTED_MATRIX_SECRET\]/);

      const upd1 = JSON.parse((await executeAgentTool(ctx, {
        id: 't2', name: 'update_task', arguments: { taskId: 'task-1', status: 'completed', resultSummary: `Done ${secret}` },
      })).output) as { ok: boolean; task: { status: string }; tasks: Array<{ id: string; isReady: boolean }> };
      assert.equal(upd1.ok, true);
      assert.equal(upd1.task.status, 'completed');
      assert.equal(upd1.tasks.find((t) => t.id === 'task-2')?.isReady, true);
      assert.doesNotMatch(JSON.stringify(upd1), new RegExp(secret));

      const listed = JSON.parse((await executeAgentTool(ctx, {
        id: 't3', name: 'list_tasks', arguments: { scope: 'node' },
      })).output) as { ok: boolean; tasks: Array<{ id: string; isReady: boolean }> };
      assert.equal(listed.ok, true);
      assert.equal(listed.tasks.length, 2);
      assert.equal(rt.tasksRepo.listTasks({ projectId: rt.projectId, nodeId: 'node-a' }).length, 2);

      assert.ok(statuses.some((s) => s.state === 'TASK_LIST_UPDATED' && s.scopeKey === 'project:ws-1:node-a' && Array.isArray(s.tasks)));
      assert.ok(statuses.some((s) => s.state === 'TASK_MILESTONE' && (s.task as { id?: string })?.id === 'task-1'));
      assert.equal(busEvents.length, 2);
      assert.equal(busEvents[0]!.workspaceId, 'ws-1');

      const branchBCtx: ToolExecContext = { ...ctx, nodeId: 'node-b' };
      await assert.rejects(
        () => executeAgentTool(branchBCtx, { id: 't4', name: 'update_task', arguments: { taskId: 'task-1', status: 'completed' } }),
        /another conversation node/i,
      );
      await assert.rejects(
        () => executeAgentTool(ctx, { id: 't5', name: 'update_task', arguments: { taskId: 'task-1', title: '   ' } }),
        /title cannot be empty/i,
      );
    } finally { rt.close(); }
  }));

  it('2b. quick chat mode persists checklist tasks, scrubs DLP, emits statuses, and rejects cross-project graph mutations', async () => {
    const rawDb = new DatabaseSync(':memory:');
    try {
      const store = new QuickChatStore(rawDb);
      const c1 = store.create({ id: 'imp-1', title: 'Checklist 1' });
      const c2 = store.create({ id: 'imp-2', title: 'Other chat' });
      const foreign = store.tasks.create(c2.id, { title: 'Foreign task' });
      const statuses: Array<Record<string, unknown>> = [];
      const busEvents: MatrixEvent[] = [];
      const bus = new DaemonEventBus();
      bus.subscribe(['task.updated'], (e) => busEvents.push(e));
      const secret = 'ghp_99887766554433221100aabbcc';
      const ctx: ToolExecContext = {
        mode: 'quick_chat', conversationId: c1.id, quickChatTasks: store.tasks,
        dlpFirewall: new DlpSecretFirewall(), eventBus: bus, emitStatus: (p) => statuses.push(p),
      };

      const setRes = JSON.parse((await executeAgentTool(ctx, {
        id: 'i1', name: 'set_tasks',
        arguments: { tasks: [{ id: 's1', title: 'Step A' }, { id: 's2', title: `Step ${secret}` }] },
      })).output) as { ok: boolean; tasks: Array<{ id: string }> };
      assert.equal(setRes.ok, true);
      assert.equal(store.tasks.list(c1.id).length, 2);
      assert.doesNotMatch(JSON.stringify(setRes), new RegExp(secret));

      const updRes = JSON.parse((await executeAgentTool(ctx, {
        id: 'i2', name: 'update_task', arguments: { taskId: 's1', status: 'in_progress' },
      })).output) as { ok: boolean; task: { status: string } };
      assert.equal(updRes.ok, true);
      assert.equal(updRes.task.status, 'in_progress');

      const listRes = JSON.parse((await executeAgentTool(ctx, { id: 'i3', name: 'list_tasks', arguments: {} })).output) as { ok: boolean; tasks: unknown[] };
      assert.equal(listRes.tasks.length, 2);

      assert.ok(statuses.some((s) => s.state === 'TASK_LIST_UPDATED' && s.scopeKey === 'quick_chat:imp-1'));
      assert.ok(statuses.some((s) => s.state === 'TASK_MILESTONE' && (s.task as { id?: string })?.id === 's1'));
      assert.equal(busEvents.length, 2);

      await assert.rejects(() => executeAgentTool(ctx, { id: 'bad1', name: 'set_tasks', arguments: { tasks: [{ title: 'Bad', blockedBy: ['s1'] }] } }), /quick chat|checklist/i);
      await assert.rejects(() => executeAgentTool(ctx, { id: 'bad2', name: 'update_task', arguments: { taskId: 's1', parentTaskId: 's2' } }), /quick chat|checklist/i);
      await assert.rejects(() => executeAgentTool(ctx, { id: 'bad3', name: 'list_tasks', arguments: { scope: 'workspace' } }), /quick chat|workspace/i);
      await assert.rejects(() => executeAgentTool(ctx, { id: 'bad4', name: 'update_task', arguments: { taskId: foreign.id, status: 'completed' } }), /conversation|belong|unknown/i);
      await assert.rejects(() => executeAgentTool(ctx, { id: 'bad5', name: 'update_task', arguments: { taskId: 's1', title: '' } }), /title cannot be empty/i);
    } finally { rawDb.close(); }
  });

  it('3. buildAgentMessages includes static task-system guidance in messages[0] identically for 0 or 5 tasks', () => withTempDir('matrix-p3-t2-msg-', (ws) => {
    const rt = new WorkspaceRuntime({ workspaceDir: ws, masterPassphrase: 'p3-t2-msg-secret', seedDemo: false });
    try {
      const m0 = buildAgentMessages({ mode: 'project', prompt: 'Solve task' }, [], { workspaceDir: ws });
      rt.tasksRepo.setTasks({
        projectId: rt.projectId, nodeId: 'n1',
        tasks: Array.from({ length: 5 }, (_, i) => ({ title: `Step ${i + 1}`, status: i === 0 ? 'in_progress' : 'pending' })),
      });
      const m5 = buildAgentMessages({ mode: 'project', prompt: 'Solve task' }, [], { workspaceDir: ws });
      assert.equal(m0[0]!.content, m5[0]!.content);
      assert.ok(m0[0]!.content.includes(TASK_TOOL_GUIDE));
      assert.match(m0[0]!.content, /set_tasks/);
      const mImp = buildAgentMessages({ mode: 'quick_chat', prompt: 'Help' }, [], {});
      assert.ok(mImp[0]!.content.includes(TASK_TOOL_GUIDE));
      const mNoTools = buildAgentMessages({ mode: 'project', prompt: 'Hi' }, [], { workspaceDir: ws, toolsEnabled: false });
      assert.equal(mNoTools[0]!.content.includes(TASK_TOOL_GUIDE), false);
    } finally { rt.close(); }
  }));
});
