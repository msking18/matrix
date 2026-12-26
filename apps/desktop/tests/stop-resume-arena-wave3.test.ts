/**
 * @fileoverview Wave 3 tests: Agent Stop/Resume edge-case fixes and Fork Arena real worktrees + merge-back.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { buildGeminiPayload } from '../../../packages/llm-gateway/src/adapters/gemini-payload.helper.ts';
import { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';
import { BackgroundTaskManager } from '../src/server/turns/runtime/background-task-manager.ts';
import { selectEligibleHistory } from '../src/server/turns/context/prompt-budget.ts';
import { enqueueSubAgentContinuations, NodeContinuationQueue } from '../src/server/turns/turn-continuation-queue.ts';
import { finalizeTurnFailure } from '../src/server/turns/turn-finalizer.helper.ts';
import { createProjectTurnStore } from '../src/server/turns/turn-store.ts';
import { createUsageAccumulator } from '../src/server/turns/context/turn-usage-recorder.ts';
import { createBootstrapDagController } from '../src/server/workspace/bootstrap-dag.helper.ts';
import { ChatWorktreeService } from '../src/server/workspace/chat-worktree-service.ts';
import { WorkspaceRuntime } from '../src/server/workspace/workspace-runtime.ts';

function withTempDir(prefix: string, fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return Promise.resolve(fn(dir)).finally(() => {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* Windows handle release */ }
  });
}

describe('Wave 3: Stop/Resume Fixes & Fork Arena Overhaul', () => {
  it('skips zombie parent continuation when background sub-agent receipt is ABORTED', async () => {
    let startedCount = 0;
    const queue = new NodeContinuationQueue();
    enqueueSubAgentContinuations({
      evt: {
        isBackground: true,
        parentTarget: { mode: 'project', projectId: 'p1', nodeId: 'n1', provider: 'gemini', modelId: 'gemini-2.5-flash' },
        receipt: { subagentId: 'sub-1', parentNodeId: 'n1', batchId: 'b1', role: 'coder', task: 't', status: 'ABORTED', ok: false, editedFiles: [], stepsExecuted: 1, summaryExcerpt: '', issuesDetected: [], completedAt: new Date().toISOString() },
        batchStatus: { total: 1, done: 1, running: 0, allDone: true },
      } as never,
      queue,
      getWs: () => ({ projectId: 'p1', turnsRepo: {} } as never),
      createStore: () => ({ createTurn: () => ({ id: 't1' }) }) as never,
      startTurn: async () => { startedCount += 1; return { status: 'STARTED', turnId: 't2' }; },
      emitNodeEvent: () => undefined,
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(startedCount, 0);
  });

  it('transitions DAG node out of RUNNING on finalizeTurnFailure and reconciles stale DB state on WorkspaceRuntime open', async () => {
    await withTempDir('mtx-w3-rec-', (root) => {
      const wsDir = join(root, 'ws');
      mkdirSync(wsDir, { recursive: true });
      const reg = new GlobalRegistryService({ globalDbPath: join(root, 'global.db') });
      const rt = new WorkspaceRuntime({ workspaceDir: wsDir, seedDemo: false, globalVault: reg.vault, getGlobalSettings: () => reg.settings.getGlobalSettings() });
      try {
        const node = rt.projectGraph.createConversationNode(rt.dagRepo, rt.projectId, { title: 'N1', phase: 'BUILD', provider: 'ollama', modelId: 'qwen2.5:7b', nodeType: 'ROOT', role: 'coder' }, rt.turnsRepo).node;
        rt.dagRepo.updateNodeStatus(node.id, 'RUNNING');
        const store = createProjectTurnStore(rt.turnsRepo, { projectId: rt.projectId, nodeId: node.id });
        const turn = store.createTurn({ role: 'assistant', status: 'STREAMING', provider: 'ollama', modelId: 'qwen2.5:7b', content: '' });
        const ac = new AbortController();
        ac.abort(new Error('AbortError'));
        finalizeTurnFailure({
          err: ac.signal.reason, sig: ac.signal, mode: 'project', turnId: turn.id,
          target: { mode: 'project', workspaceId: 'ws1', projectId: rt.projectId, node, title: node.title, provider: 'ollama', modelId: 'qwen2.5:7b', role: 'coder', turnStore: store, ws: { dagRepo: rt.dagRepo, getSettings: () => reg.settings.getGlobalSettings() } as never, scopeKey: `project:ws1:${node.id}` },
          usageAcc: createUsageAccumulator('qwen2.5:7b'), resolvedApiKeyId: null, resolvedIsFreeTier: false,
          fullContent: 'Partial text', fullReasoning: '', t0: Date.now(), dlp: rt.dlpFirewall, globalRegistry: reg, emit: () => undefined,
        });
        const afterAbort = rt.dagRepo.getWorkspaceGraph(rt.projectId).nodes.find((n) => n.id === node.id);
        assert.equal(afterAbort?.status, 'IDLE');

        // Simulate crash leaving STREAMING turn, RUNNING node, and in_progress task
        rt.dagRepo.updateNodeStatus(node.id, 'RUNNING');
        store.createTurn({ role: 'assistant', status: 'STREAMING', provider: 'ollama', modelId: 'qwen2.5:7b', content: '' });
        rt.tasksRepo.createTask({ projectId: rt.projectId, nodeId: node.id, title: 'Build', status: 'in_progress' });
      } finally {
        rt.close();
      }

      const rt2 = new WorkspaceRuntime({ workspaceDir: wsDir, seedDemo: false, globalVault: reg.vault, getGlobalSettings: () => reg.settings.getGlobalSettings() });
      try {
        const snap = rt2.dagRepo.getWorkspaceGraph(rt2.projectId);
        assert.equal(snap.nodes.every((n) => n.status !== 'RUNNING'), true);
        const turns = rt2.turnsRepo.listNodeTranscript(snap.nodes[0]!.id);
        assert.equal(turns.every((t) => t.status !== 'STREAMING'), true);
        const tasks = rt2.tasksRepo.listTasks({ projectId: rt2.projectId, nodeId: snap.nodes[0]!.id });
        assert.equal(tasks[0]?.status, 'blocked');
      } finally {
        rt2.close();
        reg.close();
      }
    });
  });

  it('retains partial ABORTED assistant turns on resume and merges consecutive user turns for Gemini', () => {
    const eligible = selectEligibleHistory([
      { id: '1', turnIndex: 1, role: 'user', status: 'COMPLETED', provider: 'gemini', modelId: 'm', content: 'Write code', reasoningText: '', costUsd: 0, totalTokens: 0, createdAt: '' },
      { id: '2', turnIndex: 2, role: 'assistant', status: 'ABORTED', provider: 'gemini', modelId: 'm', content: 'Here is part 1', reasoningText: '', costUsd: 0, totalTokens: 0, createdAt: '' },
      { id: '3', turnIndex: 3, role: 'assistant', status: 'ABORTED', provider: 'gemini', modelId: 'm', content: '   ', reasoningText: '', costUsd: 0, totalTokens: 0, createdAt: '' },
    ]);
    assert.equal(eligible.length, 2);
    assert.match(eligible[1]!.content, /Here is part 1[\s\S]*Interrupted by user before completion/);

    const payload = buildGeminiPayload({
      modelId: 'gemini-2.5-flash',
      role: 'coder',
      messages: [
        { role: 'user', content: 'First' },
        { role: 'user', content: 'Continue' },
      ],
    }) as { contents: Array<{ role: string; parts: Array<{ text?: string }> }> };
    assert.equal(payload.contents.length, 1);
    assert.equal(payload.contents[0]!.role, 'user');
    assert.equal(payload.contents[0]!.parts.length, 2);
  });

  it('kills background tasks scoped to aborted node via killForNode', async () => {
    await withTempDir('mtx-w3-btm-', async (dir) => {
      const btm = new BackgroundTaskManager();
      const started = btm.startBackgroundCommand({ command: 'node -e "setTimeout(() => {}, 5000)"', cwd: dir, nodeId: 'n-kill', bypassSandbox: true });
      assert.equal(started.ok, true);
      assert.equal(btm.killForNode('n-other'), 0);
      assert.equal(btm.killForNode('n-kill'), 1);
      const deadline = Date.now() + 1500;
      while (btm.list({ nodeId: 'n-kill', status: 'running' }).length > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(btm.list({ nodeId: 'n-kill', status: 'running' }).length, 0);
    });
  });

  it('provisions real Git worktrees in Fork Arena and merges winner + cleans losers via promoteArenaWinner', async () => {
    await withTempDir('mtx-w3-arena-', async (root) => {
      const wsDir = join(root, 'repo');
      mkdirSync(wsDir, { recursive: true });
      execFileSync('git', ['init'], { cwd: wsDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@matrix.local'], { cwd: wsDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Matrix Test'], { cwd: wsDir, stdio: 'ignore' });
      writeFileSync(join(wsDir, 'app.txt'), 'base\n', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: wsDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: wsDir, stdio: 'ignore' });

      const reg = new GlobalRegistryService({ globalDbPath: join(root, 'global.db') });
      const rt = new WorkspaceRuntime({ workspaceDir: wsDir, seedDemo: false, globalVault: reg.vault, getGlobalSettings: () => reg.settings.getGlobalSettings() });
      const worktreeService = new ChatWorktreeService();
      try {
        const parent = rt.projectGraph.createConversationNode(rt.dagRepo, rt.projectId, { title: 'Root', phase: 'BUILD', provider: 'gemini', modelId: 'gemini-2.5-flash', nodeType: 'ROOT', role: 'coder' }, rt.turnsRepo).node;
        const ctrl = createBootstrapDagController(() => rt, undefined, { worktreeService });
        const forked = await ctrl.forkArena({
          parentNodeId: parent.id,
          contenders: [
            { provider: 'gemini', modelId: 'gemini-2.5-flash' },
            { provider: 'anthropic', modelId: 'claude-sonnet-4-5' },
          ],
        });
        assert.equal(forked.forkedNodeIds.length, 2);

        const snap = rt.dagRepo.getWorkspaceGraph(rt.projectId);
        const wNode = snap.nodes.find((n) => n.id === forked.forkedNodeIds[0])!;
        const lNode = snap.nodes.find((n) => n.id === forked.forkedNodeIds[1])!;
        assert.ok(wNode.isolatedWorkspacePath && existsSync(wNode.isolatedWorkspacePath));
        assert.ok(lNode.isolatedWorkspacePath && existsSync(lNode.isolatedWorkspacePath));
        assert.ok(wNode.vcsBranchOrChangeId && lNode.vcsBranchOrChangeId);

        // Winner writes a file inside its isolated worktree
        writeFileSync(join(wNode.isolatedWorkspacePath, 'winner.txt'), 'winning-impl\n', 'utf8');
        const promo = await ctrl.promoteArenaWinner({ winnerNodeId: wNode.id });
        assert.equal(promo.merged, true);
        assert.deepEqual(promo.deadEndNodeIds, [lNode.id]);
        assert.equal(readFileSync(join(wsDir, 'winner.txt'), 'utf8').trim(), 'winning-impl');
        assert.equal(existsSync(wNode.isolatedWorkspacePath), false);
        assert.equal(existsSync(lNode.isolatedWorkspacePath), false);
      } finally {
        rt.close();
        reg.close();
      }
    });
  });
});
