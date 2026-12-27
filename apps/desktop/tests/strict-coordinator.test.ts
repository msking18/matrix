/** @fileoverview Unit and integration tests for Strict Coordinator orchestration, fast-path sub-agents, Quick Chat delegation, and swarm continuations. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getModeToolDefinitions, executeAgentTool } from '../src/server/turns/tools/agent-tools-executor.ts';
import { createCoordinatorEditGuard, filterStrictCoordinatorTools, resolveCoordinatorTurnConfig } from '../src/server/turns/guards/strict-coordinator.helper.ts';
import { areSpawnCallsParallelSafe } from '../src/server/turns/turn-finalizer.helper.ts';
import { setupSubAgentDagAndStore } from '../src/server/subagents/subagent-context.helper.ts';
import { buildSubAgentToolHooks } from '../src/server/subagents/turn-subagent-wiring.helper.ts';
import { DaemonEventBus } from '../src/server/daemon/daemon-event-bus.ts';
import { NodeContinuationQueue } from '../src/server/turns/turn-continuation-queue.ts';
import { subscribeSwarmContinuations } from '../src/server/turns/runtime/swarm-continuation.helper.ts';
import { buildAgentMessages } from '../src/server/turns/agent-turn-fallback.ts';
import { applySettingsPatch, DEFAULT_MATRIX_SETTINGS, resolveSweetSpotCapTokens } from '../src/server/registry/matrix-settings.helper.ts';
import { computeEffectiveContextBudget } from '../src/server/turns/context/context-window.helper.ts';
import { isProtectedPathOrCommand } from '../../../packages/security-vault/src/index.ts';
import { applyOpenRouterThinking } from '../../../packages/llm-gateway/src/adapters/thinking-mapper.ts';
import { createQuickChatToolAuthorizer, execQuickChatShellCommandAsync, resolveQuickChatCallTarget, resolveQuickChatTempRoot } from '../src/server/turns/guards/quick-chat-workspace.helper.ts';
import { QUICK_CHAT_SPAWN_SUBAGENT_TOOL } from '../src/server/turns/tools/agent-tools-schemas.helper.ts';
import { SubAgentManager } from '../src/server/subagents/subagent-manager.ts';
import { ToolApprovalBroker } from '../src/server/turns/guards/tool-approval-broker.ts';

describe('Strict Coordinator & Fast-Path Delegation', () => {
  it('resolveCoordinatorTurnConfig switches to Orchestrator only when enabled & distinct, preserving Executor defaults', () => {
    const target: any = { provider: 'gemini', modelId: 'gemini-2.5-flash', node: { orchestrateEnabled: true, activeApiKeyId: 'k-exec' } };
    const settings: any = { orchestration: { orchestrator: { provider: 'anthropic', modelId: 'claude-opus-4-6', thinkingLevel: 'high', apiKeyId: 'k-orch' } } };

    const on = resolveCoordinatorTurnConfig({ input: { mode: 'project', prompt: 'hi' }, target, settings, fallbackThinkingLevel: 'low' });
    assert.equal(on.isStrictCoordinator, true);
    assert.equal(on.activeProvider, 'anthropic');
    assert.equal(on.activeModelId, 'claude-opus-4-6');
    assert.equal(on.activeApiKeyId, 'k-orch');
    assert.equal(on.activeThinkingLevel, 'high');
    assert.equal(on.workerDefaultProvider, 'gemini');
    assert.equal(on.workerDefaultModelId, 'gemini-2.5-flash');

    const off = resolveCoordinatorTurnConfig({ input: { mode: 'project', prompt: 'hi', orchestrate: false }, target, settings, fallbackThinkingLevel: 'low' });
    assert.equal(off.isStrictCoordinator, false);
    assert.equal(off.activeProvider, 'gemini');
    assert.equal(off.activeModelId, 'gemini-2.5-flash');
    assert.equal(off.activeApiKeyId, 'k-exec');

    const same = resolveCoordinatorTurnConfig({
      input: { mode: 'project', prompt: 'hi', orchestrate: true },
      target,
      settings: { orchestration: { orchestrator: { provider: 'gemini', modelId: 'gemini-2.5-flash', thinkingLevel: 'low' } } },
      fallbackThinkingLevel: 'low',
    });
    assert.equal(same.isStrictCoordinator, false);
  });

  it('filterStrictCoordinatorTools blocks local write/shell tools while keeping read, MCP, delegation, swarm, and edit_file', () => {
    const all = [...getModeToolDefinitions('project'), { name: 'mcp__gh__get_issue', description: 'gh', parametersSchema: { type: 'object', properties: {}, required: [] } }];
    const names = new Set((filterStrictCoordinatorTools(all) ?? []).map((t) => t.name));
    for (const blocked of ['write_file', 'multi_edit', 'move_file', 'delete_file', 'run_shell', 'start_background_command', 'kill_background_task']) {
      assert.equal(names.has(blocked), false, `${blocked} should be blocked`);
    }
    for (const kept of ['read_file', 'list_files', 'search_files', 'edit_file', 'spawn_subagent', 'spawn_swarm', 'call_mcp_tool', 'mcp__gh__get_issue', 'search_memory']) {
      assert.equal(names.has(kept), true, `${kept} should be kept`);
    }
  });

  it('createCoordinatorEditGuard allows 2 small edits, ignores failed attempts, and blocks >40 lines or 3rd edit', () => {
    const guard = createCoordinatorEditGuard(2, 40);
    assert.equal(guard.check({ oldText: 'a', newText: 'b' }), null);
    // Simulate failed edit attempt (recordSuccess not called) -> does not consume quota
    assert.equal(guard.check({ oldText: 'a', newText: 'b' }), null);
    guard.recordSuccess();
    assert.match(guard.check({ oldText: 'x\n'.repeat(41), newText: 'y' }) ?? '', /40 changed lines/);
    assert.equal(guard.check({ oldText: 'c', newText: 'd' }), null);
    guard.recordSuccess();
    assert.match(guard.check({ oldText: 'e', newText: 'f' }) ?? '', /cap \(2\) reached/);
  });

  it('areSpawnCallsParallelSafe parallelizes only worktree or disjoint targetFiles', () => {
    const mk = (args: Record<string, unknown>) => ({ id: '1', name: 'spawn_subagent', arguments: args });
    assert.equal(areSpawnCallsParallelSafe([mk({ task: 'a', isolation: 'worktree' }), mk({ task: 'b', isolation: 'worktree' })]), true);
    assert.equal(areSpawnCallsParallelSafe([mk({ task: 'a', targetFiles: ['src/a.ts'] }), mk({ task: 'b', targetFiles: ['src/b.ts'] })]), true);
    assert.equal(areSpawnCallsParallelSafe([mk({ task: 'a', targetFiles: ['src/a.ts'] }), mk({ task: 'b', targetFiles: ['./src/a.ts'] })]), false);
    assert.equal(areSpawnCallsParallelSafe([mk({ task: 'a', targetFiles: ['src'] }), mk({ task: 'b', targetFiles: ['src/b.ts'] })]), false);
    assert.equal(areSpawnCallsParallelSafe([mk({ task: 'a' }), mk({ task: 'b', targetFiles: ['src/b.ts'] })]), false);
  });

  it('fast-path spawn_subagent skips temp DAG creation while preserving non-fast-path behavior', () => {
    let createdNodes = 0;
    const rt: any = { dagRepo: { createNode: () => { createdNodes += 1; }, createEdge: () => {} } };
    const parentTarget: any = { mode: 'project', projectId: 'p1', nodeId: 'n1', provider: 'gemini', modelId: 'gemini-2.5-flash' };

    const fast = setupSubAgentDagAndStore({ fastPath: true, parentTarget, rt, subId: 'sub-1', subCkptId: 'ckpt-1', childRole: 'coder', task: 'quick edit', provider: 'gemini', modelId: 'gemini-2.5-flash' });
    assert.deepEqual(fast, {});
    assert.equal(createdNodes, 0);

    const bg = setupSubAgentDagAndStore({ fastPath: false, parentTarget, rt, subId: 'sub-2', subCkptId: 'ckpt-2', childRole: 'coder', task: 'bg task', provider: 'gemini', modelId: 'gemini-2.5-flash' });
    assert.equal(bg.childNodeId, 'sub-2');
    assert.equal(createdNodes, 1);
  });

  it('Quick Chat exposes spawn_subagent and wires shared-tree sub-agent execution', async () => {
    assert.ok(getModeToolDefinitions('quick_chat').some((t) => t.name === 'spawn_subagent'));
    let seenTask = '';
    const hooks = buildSubAgentToolHooks({
      ws: null,
      fsWorkingDir: process.cwd(),
      parentTarget: { mode: 'quick_chat', provider: 'gemini', modelId: 'gemini-2.5-flash' },
      sig: new AbortController().signal,
      emitProgress: () => {},
      resolveAdapter: async () => ({
        apiKeyId: null,
        adapter: {
          chatStream: async function* (req) {
            seenTask = String(req.messages.at(-1)?.content ?? '');
            yield { type: 'text', text: 'Quick Chat sub-agent done.' };
          },
        } as any,
      }),
      executeTool: async () => ({ output: 'ok' }),
    });
    const res = await executeAgentTool({ mode: 'quick_chat', spawnSubagent: hooks.spawnSubagent, authorizeTool: async () => ({ allowed: true, workingDir: process.cwd() }) }, { id: 's1', name: 'spawn_subagent', arguments: { task: 'Check quick chat file', isolation: 'worktree' } });
    const parsed = JSON.parse(res.output);
    assert.equal(parsed.ok, true);
    assert.equal(seenTask, 'Check quick chat file');
    assert.match(parsed.summary, /Quick Chat sub-agent done/);
  });

  it('subscribeSwarmContinuations wakes parent node once per swarm on completion/conflict', async () => {
    const bus = new DaemonEventBus();
    const queue = new NodeContinuationQueue();
    const started: Array<{ nodeId: string; prompt: string }> = [];
    const swarmObj = {
      session: { id: 'sw-1', title: 'Auth Swarm', status: 'COMPLETED', projectId: 'p1', parentNodeId: 'n-parent' },
      workers: [{ id: 'w-1', name: 'worker-a', status: 'COMPLETED' }],
    };
    const unsub = subscribeSwarmContinuations({
      ws: {
        workspaceId: 'ws-1',
        projectId: 'p1',
        turnsRepo: {} as any,
        dagRepo: { getNode: () => ({ activeProvider: 'gemini', activeModelId: 'gemini-2.5-flash' }) },
        swarmOrchestrator: { getSwarm: (id) => (id === 'sw-1' ? (swarmObj as any) : null) },
        swarmMailbox: { getInbox: () => [{ fromName: 'worker-a', kind: 'handoff', summary: 'Updated auth.ts' }] as any },
      },
      eventBus: bus,
      queue,
      createStore: () => ({ createTurn: () => ({}) }),
      startTurn: async (i) => { started.push({ nodeId: i.nodeId, prompt: i.prompt }); return { runId: 'run-wake' }; },
      awaitRun: async () => {},
      getActiveRunId: () => undefined,
    });
    bus.publish({ topic: 'swarm.completed', source: 'test', workspaceId: 'ws-1', payload: { swarmId: 'sw-1' } });
    bus.publish({ topic: 'swarm.completed', source: 'test', workspaceId: 'ws-1', payload: { swarmId: 'sw-1' } });
    await new Promise((r) => setTimeout(r, 25));
    unsub();
    assert.equal(started.length, 1);
    assert.equal(started[0]?.nodeId, 'n-parent');
    assert.match(started[0]?.prompt ?? '', /\[SWARM_COMPLETION_ACK\].*Updated auth\.ts/s);
  });

  it('buildAgentMessages injects Strict Coordinator directive only when isStrictCoordinator is true', () => {
    const off = buildAgentMessages({ mode: 'project', prompt: 'hi' }, [], { toolsEnabled: true, isStrictCoordinator: false });
    assert.equal(off[0]?.content.includes('Strict Coordinator mode'), false);
    const on = buildAgentMessages({ mode: 'project', prompt: 'hi' }, [], { toolsEnabled: true, isStrictCoordinator: true });
    assert.equal(on[0]?.content.includes('Strict Coordinator mode'), true);
  });

  it('resolveSweetSpotCapTokens and computeEffectiveContextBudget enforce global max ceiling and per-model caps', () => {
    const base = { ...DEFAULT_MATRIX_SETTINGS, contextWindowCapMode: 'custom' as const, contextWindowCapTokens: 1_000_000, modelContextCaps: { 'gemini::pro-512k': 256_000 } };
    assert.equal(resolveSweetSpotCapTokens(base, 'gemini::pro-512k'), 256_000);
    assert.equal(resolveSweetSpotCapTokens(base, 'gemini::other-1m'), 1_000_000);

    // Global max acts as a hard ceiling even if per-model override is higher
    const loweredGlobal = { ...base, contextWindowCapTokens: 128_000 };
    assert.equal(resolveSweetSpotCapTokens(loweredGlobal, 'gemini::pro-512k'), 128_000);

    // 1M global max on a 512k model clamps cleanly to the 512k model's usable window
    const budget = computeEffectiveContextBudget({ provider: 'gemini', modelId: 'pro-512k', contextWindow: 512_000, maxOutputTokens: 16_384, thinkingLevel: 'auto', sweetSpotCapTokens: resolveSweetSpotCapTokens(base, 'gemini::pro-512k-unmodified') });
    assert.equal(budget.effectiveInputTokens, 512_000 - 16_384 - 4_096);

    // applySettingsPatch merges and clears modelContextCaps with null
    const patched = applySettingsPatch(base, { modelContextCaps: { 'gemini::pro-512k': null, 'anthropic::opus': 180_000 } }, true);
    assert.equal(patched.modelContextCaps?.['gemini::pro-512k'], undefined);
    assert.equal(patched.modelContextCaps?.['anthropic::opus'], 180_000);
  });

  it('isProtectedPathOrCommand allows Quick Chat temp/quick-chat while blocking temp/impromptu and .matrix internals', () => {
    assert.equal(isProtectedPathOrCommand('C:\\Users\\foo\\.matrix\\temp\\quick-chat\\qc-123').blocked, false);
    assert.equal(isProtectedPathOrCommand('C:\\Users\\foo\\.matrix\\temp\\impromptu\\imp-123').blocked, true);
    assert.equal(isProtectedPathOrCommand('C:\\Users\\foo\\.matrix\\global.db').blocked, true);
    assert.equal(isProtectedPathOrCommand('C:\\Users\\foo\\.matrix\\temp\\other').blocked, true);
    assert.match(resolveQuickChatTempRoot('C:\\Users\\foo\\.matrix\\global.db'), /temp[/\\]quick-chat$/);
  });

  it('applyOpenRouterThinking forwards xhigh and max directly across OpenRouter models', () => {
    const p1: Record<string, unknown> = {};
    applyOpenRouterThinking(p1, { modelId: 'anthropic/claude-opus-5-5', thinkingLevel: 'xhigh' } as any);
    assert.deepEqual(p1.reasoning, { effort: 'xhigh' });
    const p2: Record<string, unknown> = {};
    applyOpenRouterThinking(p2, { modelId: 'openai/gpt-6.3-astra', thinkingLevel: 'xhigh' } as any);
    assert.deepEqual(p2.reasoning, { effort: 'xhigh' });
    const p3: Record<string, unknown> = {};
    applyOpenRouterThinking(p3, { modelId: 'deepseek/deepseek-v4.1-flash-1214', thinkingLevel: 'xhigh' } as any);
    assert.deepEqual(p3.reasoning, { effort: 'xhigh' });
    const p4: Record<string, unknown> = {};
    applyOpenRouterThinking(p4, { modelId: 'deepseek/deepseek-v4.1-flash-1214', thinkingLevel: 'max' } as any);
    assert.deepEqual(p4.reasoning, { effort: 'max' });
  });

  it('createQuickChatToolAuthorizer coalesces concurrent in-flight approvals and SubAgentManager tracks Quick Chat runs', async () => {
    let reqCount = 0;
    const broker = new ToolApprovalBroker();
    const origReq = broker.requestApproval.bind(broker);
    const approvals: string[] = [];
    broker.requestApproval = (req) => {
      reqCount += 1;
      const out = origReq(req);
      approvals.push(out.approval.approvalId);
      return out;
    };
    const store: any = { get: () => ({ id: 'imp-1', workingDir: undefined, approvedCapabilities: [] }), getDefaultTempDir: () => process.cwd(), setWorkspacePolicy: () => {} };
    const auth = createQuickChatToolAuthorizer({ runId: 'r1', conversationId: 'imp-1', quickChatStore: store, approvalBroker: broker, signal: new AbortController().signal, emitStatus: () => {} });
    const pA = auth('subAgentSpawn', { id: '1', name: 'spawn_subagent', arguments: { task: 'a' } });
    const pB = auth('subAgentSpawn', { id: '2', name: 'spawn_subagent', arguments: { task: 'b' } });
    assert.equal(reqCount, 1);
    broker.resolveApproval(approvals[0]!, { approved: true, alwaysAllow: true });
    const [rA, rB] = await Promise.all([pA, pB]);
    assert.equal(rA.allowed, true);
    assert.equal(rB.allowed, true);

    const mgr = new SubAgentManager();
    const hooks = buildSubAgentToolHooks({
      ws: null,
      subagentManager: mgr,
      fsWorkingDir: process.cwd(),
      parentTarget: { mode: 'quick_chat', nodeId: 'imp-1', provider: 'gemini', modelId: 'gemini-2.5-flash' },
      sig: new AbortController().signal,
      emitProgress: () => {},
      resolveAdapter: async () => ({ apiKeyId: null, adapter: { chatStream: async function* () { yield { type: 'text', text: 'done' }; } } as any }),
      executeTool: async () => ({ output: 'ok' }),
    });
    const out = await hooks.spawnSubagent!({ task: 'test' });
    assert.ok(mgr.get(String(out.subagentId)));
  });

  it('Quick Chat resolves relative targetDir against fallbackDir, keeps workingDir on Allow Once, blocks app.asar, and exposes background', async () => {
    const scratch = process.platform === 'win32' ? 'C:\\Users\\foo\\.matrix\\temp\\quick-chat\\imp-1' : '/tmp/foo/.matrix/temp/quick-chat/imp-1';
    const otherDir = process.platform === 'win32' ? 'C:\\Temp\\other' : '/tmp/other';
    const otherFile = process.platform === 'win32' ? 'C:\\Temp\\other\\note.txt' : '/tmp/other/note.txt';
    const tgt = resolveQuickChatCallTarget({ id: '1', name: 'read_file', arguments: { filePath: 'a.txt', targetDir: '.' } }, scratch);
    assert.equal(tgt.proposedDir, scratch);

    const updates: Array<Record<string, unknown>> = [];
    const broker = new ToolApprovalBroker();
    const origReq = broker.requestApproval.bind(broker);
    const ids: string[] = [];
    broker.requestApproval = (req) => { const out = origReq(req); ids.push(out.approval.approvalId); return out; };
    const store: any = {
      get: () => ({ id: 'imp-1', workingDir: scratch, approvedCapabilities: [] }),
      getDefaultTempDir: () => scratch,
      setWorkspacePolicy: (_id: string, patch: Record<string, unknown>) => { updates.push(patch); },
    };
    const auth = createQuickChatToolAuthorizer({ runId: 'r2', conversationId: 'imp-1', quickChatStore: store, approvalBroker: broker, signal: new AbortController().signal, emitStatus: () => {} });
    const p = auth('fileRead', { id: '2', name: 'read_file', arguments: { filePath: otherFile } });
    broker.resolveApproval(ids[0]!, { approved: true, alwaysAllow: false, workingDir: otherDir });
    const res = await p;
    assert.equal(res.allowed, true);
    assert.equal(updates.length, 0);

    assert.equal(isProtectedPathOrCommand('C:\\Program Files\\Matrix\\resources\\app.asar\\index.js').blocked, true);
    assert.equal('background' in (QUICK_CHAT_SPAWN_SUBAGENT_TOOL.parametersSchema.properties as Record<string, unknown>), true);
  });

  it('execQuickChatShellCommandAsync does not block event loop and cancels promptly on AbortSignal', async () => {
    const ac = new AbortController();
    let timerFired = false;
    const t0 = Date.now();
    const p = execQuickChatShellCommandAsync({
      cwd: process.cwd(),
      command: 'node -e "setTimeout(()=>{}, 10000)"',
      bypassSandbox: true,
      signal: ac.signal,
    });
    setTimeout(() => { timerFired = true; ac.abort(); }, 120);
    const res = await p;
    const elapsed = Date.now() - t0;
    assert.equal(timerFired, true);
    assert.equal(res.executed, true);
    assert.equal(res.exitCode, 1);
    assert.ok(elapsed < 2500, `Expected prompt abort (<2500ms), got ${elapsed}ms`);
  });
});
