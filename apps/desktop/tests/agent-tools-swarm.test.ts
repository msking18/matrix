/**
 * @fileoverview TDD tests for Task 6: Agent Swarm & IPC Tools (`agent-tools-swarm.helper.ts`),
 * schema/executor wiring, DLP scrubbing, quick chat denial, and WorkspaceRuntime lifecycle.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DlpSecretFirewall } from '../../../packages/security-vault/src/index.ts';
import type { LLMChatRequest } from '../../../packages/shared-types/src/index.ts';
import { applyMigrations, MatrixDatabase, SwarmRepository, WorkspaceTasksRepository } from '../../../packages/storage/src/index.ts';
import { DaemonEventBus } from '../src/server/daemon/daemon-event-bus.ts';
import { SwarmArtifactStore } from '../src/server/swarm/swarm-artifact-store.ts';
import { SwarmIpcMailbox } from '../src/server/swarm/swarm-ipc-mailbox.ts';
import { SwarmOrchestrator } from '../src/server/swarm/swarm-orchestrator.ts';
import { executeAgentTool, getModeToolDefinitions, type ToolExecContext } from '../src/server/turns/tools/agent-tools-executor.ts';
import { isSwarmTool, SWARM_COORDINATOR_TOOLS, SWARM_WORKER_TOOLS } from '../src/server/turns/tools/agent-tools-swarm.helper.ts';
import { WorkspaceRuntime } from '../src/server/workspace/workspace-runtime.ts';
import { createMockAdapter, initTempGitRepo, rmSafe, waitUntil, worktreeWriteTool } from './swarm-orchestrator-fixtures.ts';

const COORD_NAMES = ['spawn_swarm', 'check_swarm', 'cancel_swarm', 'send_agent_message', 'read_artifact', 'read_agent_output', 'resolve_swarm_conflict'];
const WORKER_NAMES = ['send_agent_message', 'read_artifact', 'read_agent_output', 'wait_for_message'];
const ALL_SWARM_NAMES = Array.from(new Set([...COORD_NAMES, ...WORKER_NAMES]));
const SECRET = 'ghp_1234567890abcdefghij123456';

describe('Task 6: Agent Swarm & IPC Tools + WorkspaceRuntime Wiring', () => {
  it('1. exposes swarm tools in PROJECT_TOOLS (with spawn_subagent.isolation), excludes from QUICK_CHAT_TOOLS, and denies in quick chat mode', async () => {
    assert.deepEqual(SWARM_COORDINATOR_TOOLS.map((t) => t.name), COORD_NAMES);
    assert.deepEqual(SWARM_WORKER_TOOLS.map((t) => t.name), WORKER_NAMES);
    for (const name of ALL_SWARM_NAMES) assert.equal(isSwarmTool(name), true);
    assert.equal(isSwarmTool('read_file'), false);

    const projectDefs = getModeToolDefinitions('project');
    const quickChatDefs = getModeToolDefinitions('quick_chat');
    const projectMap = new Map(projectDefs.map((t) => [t.name, t]));
    const quickChatSet = new Set(quickChatDefs.map((t) => t.name));

    for (const name of COORD_NAMES) assert.ok(projectMap.has(name), `project missing ${name}`);
    for (const name of ALL_SWARM_NAMES) assert.equal(quickChatSet.has(name), false, `quick chat must exclude ${name}`);

    const spawnSubProps = projectMap.get('spawn_subagent')!.parametersSchema.properties as Record<string, { enum?: string[] }>;
    assert.deepEqual(spawnSubProps.isolation?.enum, ['shared', 'worktree']);

    const impCtx: ToolExecContext = { mode: 'quick_chat', conversationId: 'conv-1', dlpFirewall: new DlpSecretFirewall() };
    for (const name of ALL_SWARM_NAMES) {
      await assert.rejects(
        () => executeAgentTool(impCtx, { id: `c-${name}`, name, arguments: {} }),
        /denied in Quick Chat mode/i,
      );
    }
  });

  it('2. dispatches spawn_swarm, check_swarm, send_agent_message, read_artifact, read_agent_output, and cancel_swarm with DLP scrubbing', async () => {
    const db = new MatrixDatabase(':memory:');
    applyMigrations(db);
    const swarmRepo = new SwarmRepository(db);
    const tasksRepo = new WorkspaceTasksRepository(db);
    const eventBus = new DaemonEventBus(50);
    const dlp = new DlpSecretFirewall();
    const artifactStore = new SwarmArtifactStore(swarmRepo, dlp);
    const mailbox = new SwarmIpcMailbox({ swarmRepo, tasksRepo, eventBus, firewall: dlp });
    const adapter = createMockAdapter(async function* (req: LLMChatRequest) {
      if (req.messages[0]?.content.includes('backend')) {
        yield { type: 'text', text: `Backend output ${SECRET} ${'X'.repeat(80)}` };
      } else {
        yield { type: 'tool_call', toolCall: { id: 'w1', name: 'wait_for_message', arguments: { reason: 'Wait for backend' } } };
      }
    });
    const orchestrator = new SwarmOrchestrator({
      projectId: 'proj-1', workspaceDir: 'D:/temp/swarm-tools-ws', swarmRepo, tasksRepo,
      artifactStore, mailbox, eventBus, resolveAdapter: async () => ({ adapter, apiKeyId: null }),
    });

    const ctx: ToolExecContext = {
      mode: 'project', projectId: 'proj-1', nodeId: 'node-1', workspaceDir: 'D:/temp/swarm-tools-ws',
      dlpFirewall: dlp, swarmOrchestrator: orchestrator, swarmMailbox: mailbox, swarmArtifactStore: artifactStore,
    };

    try {
      const spawned = JSON.parse((await executeAgentTool(ctx, {
        id: 'tc-1', name: 'spawn_swarm',
        arguments: {
          title: `Build ${SECRET}`, isolationMode: 'shared',
          workers: [
            { id: 'w-be', name: 'backend', role: 'coder', taskPrompt: 'Build API' },
            { id: 'w-fe', name: 'frontend', role: 'coder', taskPrompt: 'Build UI' },
          ],
        },
      })).output) as { ok: boolean; swarmId: string };
      assert.equal(spawned.ok, true);
      assert.doesNotMatch(JSON.stringify(spawned), new RegExp(SECRET));

      await waitUntil(() => swarmRepo.getWorker('w-be')?.status === 'COMPLETED');

      const checked = JSON.parse((await executeAgentTool(ctx, {
        id: 'tc-2', name: 'check_swarm', arguments: { swarmId: spawned.swarmId },
      })).output) as { ok: boolean; workers: Array<{ id: string; outputArtifactId: string | null }> };
      assert.equal(checked.ok, true);
      const artId = checked.workers.find((w) => w.id === 'w-be')?.outputArtifactId;
      assert.ok(artId);

      const artSlice = JSON.parse((await executeAgentTool(ctx, {
        id: 'tc-3', name: 'read_artifact', arguments: { artifactId: artId, offset: 0, limit: 40 },
      })).output) as { ok: boolean; content: string; nextOffset: number | null };
      assert.equal(artSlice.ok, true);
      assert.ok(artSlice.nextOffset !== null && artSlice.content.length <= 40);
      assert.doesNotMatch(artSlice.content, new RegExp(SECRET));

      const agentOut = JSON.parse((await executeAgentTool(ctx, {
        id: 'tc-4', name: 'read_agent_output', arguments: { agentId: 'w-be', offset: 0, limit: 200 },
      })).output) as { ok: boolean; content: string };
      assert.equal(agentOut.ok, true);
      assert.match(agentOut.content, /\[REDACTED_MATRIX_SECRET\]/);

      const msgRes = JSON.parse((await executeAgentTool(ctx, {
        id: 'tc-5', name: 'send_agent_message',
        arguments: { swarmId: spawned.swarmId, to: '@frontend', kind: 'contract', summary: `Contract ready ${SECRET}`, artifactIds: [artId] },
      })).output) as { ok: boolean; message: { summary: string } };
      assert.equal(msgRes.ok, true);
      assert.doesNotMatch(msgRes.message.summary, new RegExp(SECRET));
      assert.match(msgRes.message.summary, /\[REDACTED_MATRIX_SECRET\]/);

      const cancelled = JSON.parse((await executeAgentTool(ctx, {
        id: 'tc-6', name: 'cancel_swarm', arguments: { swarmId: spawned.swarmId },
      })).output) as { ok: boolean };
      assert.equal(cancelled.ok, true);
      assert.equal(swarmRepo.getSession(spawned.swarmId)?.status, 'ABORTED');
    } finally {
      orchestrator.dispose();
      db.close();
    }
  });

  it('2b. dispatches resolve_swarm_conflict on conflicted worktree swarm', async () => {
    const repo = initTempGitRepo('swarm-tool-conflict-');
    const db = new MatrixDatabase(':memory:');
    applyMigrations(db);
    const swarmRepo = new SwarmRepository(db);
    const eventBus = new DaemonEventBus(50);
    const dlp = new DlpSecretFirewall();
    const adapter = createMockAdapter(async function* (req: LLMChatRequest) {
      if (req.messages.some((m) => m.role === 'tool')) { yield { type: 'text', text: 'done' }; return; }
      const val = req.messages[0]?.content.includes('wa') ? '10' : '20';
      yield { type: 'tool_call', toolCall: { id: 'ed1', name: 'write_file', arguments: { filePath: 'shared.ts', content: `export const value = ${val};\n` } } };
    });
    const { SwarmWorktreeCoordinator } = await import('../src/server/swarm/swarm-worktree-coordinator.ts');
    const orchestrator = new SwarmOrchestrator({
      projectId: 'proj-c', workspaceDir: repo, swarmRepo, eventBus,
      worktreeCoordinator: new SwarmWorktreeCoordinator(), executeTool: worktreeWriteTool,
      resolveAdapter: async () => ({ adapter, apiKeyId: null }),
    });
    const ctx: ToolExecContext = { mode: 'project', projectId: 'proj-c', workspaceDir: repo, dlpFirewall: dlp, swarmOrchestrator: orchestrator };
    try {
      const sw = JSON.parse((await executeAgentTool(ctx, {
        id: 'tc-s', name: 'spawn_swarm',
        arguments: { title: 'Conflict', isolationMode: 'worktree', workers: [{ id: 'wa', name: 'wa', role: 'coder' }, { id: 'wb', name: 'wb', role: 'coder' }] },
      })).output) as { swarmId: string };
      await waitUntil(() => swarmRepo.getSession(sw.swarmId)?.status === 'CONFLICT');

      const resolved = JSON.parse((await executeAgentTool(ctx, {
        id: 'tc-r', name: 'resolve_swarm_conflict', arguments: { swarmId: sw.swarmId, strategy: 'manual' },
      })).output) as { ok: boolean; status: string };
      assert.equal(resolved.ok, true);
      assert.equal(resolved.status, 'COMPLETED');
    } finally {
      orchestrator.dispose();
      db.close();
      rmSafe(repo);
    }
  });

  it('3. WorkspaceRuntime initializes swarm services on open and disposes cleanly on close()', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ws-swarm-rt-'));
    try {
      const bus = new DaemonEventBus(20);
      const rt = new WorkspaceRuntime({ workspaceDir: dir, masterPassphrase: 'secret', seedDemo: false, eventBus: bus });
      assert.ok(rt.swarmRepo);
      assert.ok(rt.swarmArtifactStore);
      assert.ok(rt.swarmMailbox);
      assert.ok(rt.swarmWorktreeCoordinator);
      assert.ok(rt.swarmOrchestrator);

      let disposeCalled = false;
      const origDispose = rt.swarmOrchestrator.dispose.bind(rt.swarmOrchestrator);
      rt.swarmOrchestrator.dispose = () => { disposeCalled = true; origDispose(); };

      rt.close();
      assert.equal(disposeCalled, true);
      assert.throws(() => rt.swarmOrchestrator, /No active project workspace is open/);
      assert.throws(() => rt.swarmRepo, /No active project workspace is open/);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});
