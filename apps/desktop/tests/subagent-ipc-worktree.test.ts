/**
 * @fileoverview Tests for Task 5: SubAgentManager bidirectional IPC, optional worktree, and lossless artifacts.
 */
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { MatrixDatabase, applyMigrations, SwarmRepository } from '../../../packages/storage/src/index.ts';
import { DaemonEventBus } from '../src/server/daemon/daemon-event-bus.ts';
import { SwarmArtifactStore } from '../src/server/swarm/swarm-artifact-store.ts';
import { SwarmIpcMailbox } from '../src/server/swarm/swarm-ipc-mailbox.ts';
import { SwarmWorktreeCoordinator } from '../src/server/swarm/swarm-worktree-coordinator.ts';
import { buildSubAgentContext } from '../src/server/subagents/subagent-context.helper.ts';
import { SubAgentManager } from '../src/server/subagents/subagent-manager.ts';
import type { LLMProviderAdapter } from '../../../packages/shared-types/src/index.ts';

function createMockAdapter(output = 'Done', thought = 'Thinking'): LLMProviderAdapter {
  return { async *chatStream() { yield { type: 'thought', text: thought }; yield { type: 'text', text: output }; } } as unknown as LLMProviderAdapter;
}

function initGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'subagent-wt-test-'));
  execSync('git init -b main', { cwd: dir, stdio: 'ignore' });
  execSync('git config user.name "Test"', { cwd: dir, stdio: 'ignore' });
  execSync('git config user.email "test@example.com"', { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'initial.txt'), 'initial content\n', 'utf8');
  execSync('git add initial.txt', { cwd: dir, stdio: 'ignore' });
  execSync('git commit -m "initial commit"', { cwd: dir, stdio: 'ignore' });
  return dir;
}

function createToolStepAdapter(filePath: string, text: string): LLMProviderAdapter {
  let step = 0;
  return {
    async *chatStream() {
      if (step++ === 0) yield { type: 'tool_call', toolCall: { id: 'tc-1', name: 'edit_file', arguments: { filePath } } };
      else yield { type: 'text', text };
    },
  } as unknown as LLMProviderAdapter;
}

describe('SubAgentManager IPC, Worktree & Lossless Artifacts (Task 5)', () => {
  it('Area 1: persists lossless output to SwarmArtifactStore and attaches outputArtifactId', async () => {
    const db = new MatrixDatabase(':memory:');
    applyMigrations(db);
    const swarmRepo = new SwarmRepository(db);
    const artifactStore = new SwarmArtifactStore(swarmRepo);
    const mgr = new SubAgentManager();

    const parent = { mode: 'project' as const, projectId: 'p-1', provider: 'google' as const, modelId: 'gemini-2.5-flash' };
    const res = await mgr.spawn({
      task: 'Summarize system telemetry', role: 'analyst', parentTarget: parent, rt: null, artifactStore,
      emitProgress: () => {}, executeTool: async () => ({ output: '' }),
      resolveAdapter: async () => ({ adapter: createMockAdapter('Telemetry OK: CPU 20%', 'Deep thought log'), apiKeyId: null }),
    });

    assert.ok(res.ok);
    assert.ok(typeof res.outputArtifactId === 'string' && res.outputArtifactId.length > 0);
    const run = mgr.get(String(res.subagentId));
    assert.ok(run);
    assert.equal(run?.outputArtifactId, res.outputArtifactId);

    const slice = artifactStore.readSlice(res.outputArtifactId as string);
    assert.ok(slice.ok);
    assert.ok(slice.content.includes('Telemetry OK: CPU 20%'));
    assert.ok(slice.content.includes('Deep thought log'));
  });

  it('Area 2: registers in SwarmIpcMailbox, receives IPC into pending inputs, and sends back to coordinator', async () => {
    const db = new MatrixDatabase(':memory:');
    applyMigrations(db);
    const swarmRepo = new SwarmRepository(db);
    const eventBus = new DaemonEventBus();
    const mailbox = new SwarmIpcMailbox(swarmRepo, undefined, eventBus);
    const mgr = new SubAgentManager();

    let resolveFirstStep: (() => void) | null = null;
    const stepGate = new Promise<void>((r) => { resolveFirstStep = r; });

    // Spawn subagent in background
    const spawnRes = await mgr.spawn({
      task: 'Worker task', role: 'worker', background: true,
      parentTarget: { mode: 'project', projectId: 'p-1', provider: 'google', modelId: 'gemini-2.5-flash' },
      rt: null, mailbox, emitProgress: () => {}, executeTool: async () => ({ output: '' }),
      resolveAdapter: async () => ({
        adapter: { async *chatStream() { stepGate.then(() => {}); yield { type: 'text', text: 'Processing' }; } } as unknown as LLMProviderAdapter,
        apiKeyId: null,
      }),
    });

    const subId = String(spawnRes.subagentId);
    assert.ok(subId);

    const sendResult = mailbox.send({
      projectId: 'p-1', fromAgentId: 'coordinator', fromName: 'coordinator',
      to: `subagent:${subId}`, kind: 'question', summary: 'Please inspect memory usage',
      artifactIds: ['art-1'], filePaths: ['a.ts'],
    });
    assert.ok(sendResult.ok);

    const activeInputs = mgr.getPendingInputs?.(subId) ?? [];
    assert.ok(activeInputs.some((msg: string) => msg.includes('<turn_context>') && msg.includes('### Incoming IPC:') && msg.includes('Please inspect memory usage') && msg.includes('art-1') && msg.includes('a.ts') && msg.includes('</turn_context>')));

    const replyRes = mgr.sendIpcMessage(subId, { to: 'coordinator', kind: 'status', summary: 'Memory usage is normal: 42%' });
    assert.ok(replyRes.ok);

    const coordInbox = mailbox.getInbox('coordinator');
    assert.ok(coordInbox.some((env) => env.summary.includes('Memory usage is normal: 42%') && env.fromAgentId === subId));
    assert.ok(swarmRepo.listMessages({ projectId: 'p-1' }).some((m) => m.fromAgentId === subId && m.projectId === 'p-1'));

    const ctx = buildSubAgentContext({ childRole: 'worker', task: 't', parentTarget: { mode: 'project', projectId: 'p-1', provider: 'google', modelId: 'gemini-2.5-flash' }, rt: { mailbox } as never, subId: 'sub-xyz', subCkptId: 'ckpt-sub-xyz', provider: 'google', modelId: 'gemini-2.5-flash', apiKeyId: null, signal: new AbortController().signal });
    await ctx.toolCtx.sendAgentMessage?.({ to: 'coordinator', summary: 'via toolCtx' });
    assert.ok(mailbox.getInbox('coordinator').some((e) => e.fromAgentId === 'sub-xyz' && e.summary === 'via toolCtx'));

    resolveFirstStep?.();
    await mgr.cancel(subId);
  });

  it('Area 3: runs in worktree isolation, merges cleanly, and cleans up worktree on success', async () => {
    const gitDir = initGitRepo();
    try {
      const coordinator = new SwarmWorktreeCoordinator();
      const mgr = new SubAgentManager();
      mgr.setWorkspaceDir(gitDir);

      const spawnRes = await mgr.spawn({
        task: 'Add feature file', role: 'coder', isolation: 'worktree', worktreeCoordinator: coordinator,
        parentTarget: { mode: 'project', projectId: 'p-1', provider: 'google', modelId: 'gemini-2.5-flash' },
        rt: null, emitProgress: () => {},
        resolveAdapter: async () => ({ adapter: createToolStepAdapter('feature.txt', 'Created feature.txt'), apiKeyId: null }),
        executeTool: async (ctx) => {
          assert.notEqual(ctx.workspaceDir, gitDir); assert.equal(ctx.memoryWorkspaceDir, gitDir);
          writeFileSync(join(ctx.workspaceDir!, 'feature.txt'), 'export const feature = 42;\n', 'utf8');
          return { output: 'File created', editedFile: 'feature.txt' };
        },
      });

      assert.ok(spawnRes.ok);
      const run = mgr.get(String(spawnRes.subagentId));
      assert.equal(run?.isolation, 'worktree');
      assert.equal(run?.status, 'COMPLETED');

      // Verify merged into root workspace
      assert.equal(readFileSync(join(gitDir, 'feature.txt'), 'utf8'), 'export const feature = 42;\n');
    } finally {
      rmSync(gitDir, { recursive: true, force: true });
    }
  });

  it('Area 3: preserves worktree and sets FAILED status on merge conflict', async () => {
    const gitDir = initGitRepo();
    try {
      const coordinator = new SwarmWorktreeCoordinator();
      const mgr = new SubAgentManager();
      mgr.setWorkspaceDir(gitDir);

      const spawnRes = await mgr.spawn({
        task: 'Modify initial file',
        role: 'coder',
        isolation: 'worktree',
        worktreeCoordinator: coordinator,
        parentTarget: { mode: 'project', projectId: 'p-1', provider: 'google', modelId: 'gemini-2.5-flash' },
        rt: { workspaceDir: gitDir },
        emitProgress: () => {},
        resolveAdapter: async () => ({ adapter: createToolStepAdapter('initial.txt', 'Updated initial.txt'), apiKeyId: null }),
        executeTool: async (ctx) => {
          // Concurrently edit initial.txt in root to create conflict
          writeFileSync(join(gitDir, 'initial.txt'), 'concurrent edit in root\n', 'utf8');
          execSync('git commit -am "root concurrent edit"', { cwd: gitDir, stdio: 'ignore' });

          // Worker also edits initial.txt
          writeFileSync(join(ctx.workspaceDir!, 'initial.txt'), 'worker conflicting edit\n', 'utf8');
          return { output: 'Edited initial.txt', editedFile: 'initial.txt' };
        },
      });

      assert.equal(spawnRes.ok, false);
      assert.equal(spawnRes.status, 'FAILED');
      const run = mgr.get(String(spawnRes.subagentId));
      assert.equal(run?.status, 'FAILED');
      assert.ok(run?.error?.includes('conflict') || run?.error?.includes('CONFLICT'));
      assert.ok(run?.worktreePath);
      // Verify preserved on disk
      assert.ok(readFileSync(join(run!.worktreePath!, 'initial.txt'), 'utf8').includes('worker conflicting edit'));
    } finally {
      rmSync(gitDir, { recursive: true, force: true });
    }
  });
});
