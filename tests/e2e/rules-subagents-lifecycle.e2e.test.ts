/** @fileoverview E2E tests for Agenda 3: Rules CRUD/injection, Ollama think fallback, and Sub-Agent lifecycle/chat/revert. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { UnifiedLocalAdapter, type FetchLike } from '../../packages/llm-gateway/src/index.ts';
import { bootstrapWorkspaceControlPlane } from '../../apps/desktop/src/server/workspace/workspace-bootstrap.ts';
import { CustomizationsScanner } from '../../apps/desktop/src/server/customizations/customizations-scanner.ts';
import { buildAgentMessages } from '../../apps/desktop/src/server/turns/agent-turn-fallback.ts';
import { GlobalRegistryService } from '../../apps/desktop/src/server/registry/global-registry-service.ts';
import { WorkspaceRuntime } from '../../apps/desktop/src/server/workspace/workspace-runtime.ts';
import { AgentTurnRunner } from '../../apps/desktop/src/server/turns/agent-turn-runner.ts';
import { executeAgentTool } from '../../apps/desktop/src/server/turns/tools/agent-tools-executor.ts';

const ndjson = (objs: unknown[]): Response => new Response(
  new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(`${objs.map((o) => JSON.stringify(o)).join('\n')}\n`)); c.close(); } }),
  { status: 200, headers: { 'content-type': 'application/x-ndjson' } },
);

describe('Agenda 3: Rules CRUD, Ollama Think Fallback & Sub-Agent Lifecycle', () => {
  it('Test 1: Workspace & Global Rules CRUD, catalog, containment, and mode-aware injection', async () => {
    const root = mkdtempSync(join(tmpdir(), 'matrix-ag3-rules-'));
    const wsDir = join(root, 'ws'), rulesGlobalDir = join(root, 'global-rules'), agMemoryDataDir = join(root, 'ag-mem'), globalDbPath = join(root, 'global.db');
    mkdirSync(wsDir, { recursive: true }); mkdirSync(rulesGlobalDir, { recursive: true }); mkdirSync(agMemoryDataDir, { recursive: true });
    const plane = await bootstrapWorkspaceControlPlane({ workspaceDir: null, globalDbPath, rulesGlobalDir, agMemoryDataDir, enableLiveHardware: false });
    try {
      await assert.rejects(() => plane.router.handle('rules:upsert', { scope: 'workspace', slug: 'ws-fail', content: '# fail' }), /No active project workspace/i);
      const gUp = await plane.router.handle('rules:upsert', { scope: 'global', slug: 'global-style', content: '# Global\nUse strict mode.' });
      assert.equal(gUp.ok, true);
      const cat1 = await plane.router.handle('customizations:getCatalog', {});
      assert.equal(cat1.rules.some((r) => r.slug === 'global-style' && r.scope === 'USER_GLOBAL' && r.editable), true);

      await plane.rebindWorkspace(wsDir);
      const wUp = await plane.router.handle('rules:upsert', { scope: 'workspace', slug: 'ts-strict', content: '# TS\nNo any.' });
      assert.equal(wUp.ok, true);
      assert.equal(existsSync(join(wsDir, '.matrix', 'rules', 'ts-strict.md')), true);
      const cat2 = await plane.router.handle('customizations:getCatalog', {});
      assert.equal(cat2.rules.some((r) => r.slug === 'ts-strict' && r.scope === 'WORKSPACE' && r.editable), true);
      const readRes = await plane.router.handle('rules:read', { rulePath: wUp.path });
      assert.match(readRes.content, /No any\./);
      await assert.rejects(() => plane.router.handle('rules:upsert', { scope: 'workspace', slug: '../escape', content: 'bad' }));

      const scanner = new CustomizationsScanner(wsDir, { rulesGlobalDir });
      const projSys = buildAgentMessages({ mode: 'project', prompt: 'hi' }, [], { workspaceDir: wsDir, scanner })[0]!.content;
      const impSys = buildAgentMessages({ mode: 'quick_chat', prompt: 'hi' }, [], { workspaceDir: wsDir, scanner })[0]!.content;
      assert.equal(projSys.includes('Use strict mode.') && projSys.includes('No any.'), true);
      assert.equal(impSys.includes('Use strict mode.') && !impSys.includes('No any.'), true);

      assert.equal((await plane.router.handle('rules:delete', { scope: 'global', slug: 'global-style' })).deleted, true);
      assert.equal((await plane.router.handle('rules:delete', { scope: 'workspace', slug: 'ts-strict' })).deleted, true);
    } finally {
      plane.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('Test 2: Ollama think HTTP 400 auto-fallback retries without think', async () => {
    let calls = 0;
    const fetchFn: FetchLike = async (_url, init) => {
      calls++;
      const body = JSON.parse(String(init?.body ?? '{}')) as { think?: unknown };
      if (body.think !== undefined) return new Response(JSON.stringify({ error: '"qwen2.5:3b" does not support thinking' }), { status: 400, headers: { 'content-type': 'application/json' } });
      return ndjson([{ message: { content: 'ok after retry' }, done: true }]);
    };
    const adapter = new UnifiedLocalAdapter({ runtime: 'ollama', fetchFn });
    let text = '';
    for await (const c of adapter.chatStream({ modelId: 'qwen2.5:3b', thinkingLevel: 'high', role: 'coder', messages: [{ role: 'user', content: 'hi' }] })) {
      if (c.type === 'text' && c.text) text += c.text;
    }
    assert.equal(calls, 2);
    assert.equal(text, 'ok after retry');
  });

  it('Test 3: Sub-agent thinking steps, DAG cleanup, interactive chat, isolated revert, failed pruning & cancel', async () => {
    const root = mkdtempSync(join(tmpdir(), 'matrix-ag3-sub-'));
    const ws = join(root, 'ws'), rulesGlobalDir = join(root, 'rules'), agMemoryDataDir = join(root, 'ag-mem'), globalDbPath = join(root, 'global.db');
    mkdirSync(ws, { recursive: true }); mkdirSync(rulesGlobalDir, { recursive: true }); mkdirSync(agMemoryDataDir, { recursive: true });

    let chatHandler: (url: string, init?: RequestInit) => Promise<Response> = async () => ndjson([{ message: { content: 'ok' }, done: true }]);
    const fetchFn: FetchLike = async (url, init) => {
      if (String(url).endsWith('/api/tags')) return new Response(JSON.stringify({ models: [{ name: 'qwen2.5:7b' }] }), { status: 200 });
      return chatHandler(String(url), init);
    };
    const globalRegistry = new GlobalRegistryService({ globalDbPath });
    globalRegistry.settings.updateGlobalSettings({ orchestration: { subAgent: { provider: 'ollama', modelId: 'qwen2.5:7b' } } });
    const rt = new WorkspaceRuntime({ workspaceDir: ws, seedDemo: true, globalVault: globalRegistry.vault, rulesGlobalDir, agMemoryDataDir, getGlobalSettings: () => globalRegistry.settings.getGlobalSettings() });
    const runner = new AgentTurnRunner({
      globalRegistry, scanner: rt.scanner, skillsManager: rt.skillsManager, mcpRegistry: rt.mcpRegistry, dlpFirewall: rt.dlpFirewall, fetchFn,
      getActiveWorkspace: () => (!rt.hasWorkspace ? null : {
        workspaceDir: rt.workspaceDir, projectId: rt.projectId,
        dagRepo: rt.dagRepo, dagLifecycle: rt.dagLifecycle, turnsRepo: rt.turnsRepo, usageRepo: rt.usageRepo, provRepo: rt.provRepo,
        keysRepo: rt.keysRepo, enclave: rt.enclave, dlpFirewall: rt.dlpFirewall, turnService: rt.turnService,
        scanner: rt.scanner, skillsManager: rt.skillsManager, mcpRegistry: rt.mcpRegistry, subagentManager: rt.subagentManager,
        getSettings: () => rt.workspaceService.getSettings(), isTemporaryNode: (id: string) => rt.projectGraph.isTemporaryNode(id),
      }),
    });

    try {
      const g0 = rt.dagRepo.getWorkspaceGraph(rt.projectId);
      const parentNodeId = g0.nodes[0]?.id ?? 'root-node';
      if (!g0.nodes[0]) rt.dagRepo.createNode({ id: parentNodeId, projectId: rt.projectId, nodeType: 'AGENT_BRANCH', title: 'Root', role: 'orchestrator', activeProvider: 'ollama', activeModelId: 'qwen2.5:7b', memoryNodeIds: [], status: 'IDLE', createdAt: new Date().toISOString() });
      const resolveAdapter = async () => ({ adapter: new UnifiedLocalAdapter({ runtime: 'ollama', fetchFn }), apiKeyId: null });
      const parentTarget = { mode: 'project' as const, projectId: rt.projectId, nodeId: parentNodeId, provider: 'ollama' as const, modelId: 'qwen2.5:7b' };

      let step = 0;
      chatHandler = async () => (++step === 1
        ? ndjson([{ message: { thinking: 'Planning edit', tool_calls: [{ function: { name: 'write_file', arguments: { filePath: 'sub-created.txt', content: 'sub' } } }] }, done: true }])
        : ndjson([{ message: { content: 'Done creating sub-created.txt' }, done: true }]));
      const res = await rt.subagentManager.spawn({ task: 'Create sub-created.txt', role: 'coder', depth: 0, parentTarget, rt, emitProgress: () => undefined, resolveAdapter, executeTool: executeAgentTool });
      const subId = String(res.subagentId);
      assert.equal(res.ok, true);
      assert.equal(res.status, 'COMPLETED');
      assert.equal((res.editedFiles as string[]).includes('sub-created.txt'), true);
      assert.equal(String(res.reasoningText).includes('Planning edit'), true);
      assert.equal(existsSync(join(ws, 'sub-created.txt')), true);
      assert.equal(rt.dagRepo.getWorkspaceGraph(rt.projectId).nodes.some((n) => n.id.startsWith('sub-')), false);
      const listed = rt.subagentManager.list(parentNodeId);
      assert.equal(listed.some((r) => r.subagentId === subId && r.steps.length > 0 && r.reasoningText.includes('Planning edit')), true);

      step = 0;
      chatHandler = async () => (++step === 1
        ? ndjson([{ message: { tool_calls: [{ function: { name: 'write_file', arguments: { filePath: 'follow-up.txt', content: 'follow' } } }] }, done: true }])
        : ndjson([{ message: { content: 'Added follow-up.txt' }, done: true }]));
      const chatRes = await runner.sendSubAgentMessage(subId, 'Also create follow-up.txt');
      assert.equal(chatRes.mode, 'continued');
      assert.equal(existsSync(join(ws, 'follow-up.txt')), true);
      assert.equal(chatRes.run.messages.length >= 4, true);
      assert.equal(rt.dagRepo.getWorkspaceGraph(rt.projectId).nodes.some((n) => n.id.startsWith('sub-')), false);

      writeFileSync(join(ws, 'parent-file.txt'), 'keep me', 'utf8');
      await rt.subagentManager.revert(subId, { workspaceDir: ws, provRepo: rt.provRepo, projectId: rt.projectId });
      assert.equal(existsSync(join(ws, 'sub-created.txt')), false);
      assert.equal(existsSync(join(ws, 'follow-up.txt')), false);
      assert.equal(readFileSync(join(ws, 'parent-file.txt'), 'utf8'), 'keep me');

      chatHandler = async () => new Response(JSON.stringify({ error: 'boom' }), { status: 500 });
      const failRes = await rt.subagentManager.spawn({ task: 'Will fail', role: 'coder', depth: 0, parentTarget, rt, emitProgress: () => undefined, resolveAdapter, executeTool: executeAgentTool });
      assert.equal(failRes.ok, false);
      assert.equal(rt.dagRepo.getWorkspaceGraph(rt.projectId).nodes.some((n) => n.id === failRes.subagentId), false);
      assert.equal(rt.subagentManager.list(parentNodeId).some((r) => r.subagentId === failRes.subagentId), false);

      chatHandler = async (_u, init) => new Promise<Response>((resolve, reject) => {
        const t = setTimeout(() => resolve(ndjson([{ message: { content: 'done' }, done: true }])), 150);
        init?.signal?.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })); }, { once: true });
      });
      const bg = await rt.subagentManager.spawn({ task: 'Slow bg task', role: 'coder', depth: 0, background: true, parentTarget, rt, emitProgress: () => undefined, resolveAdapter, executeTool: executeAgentTool });
      const bgId = String(bg.subagentId);
      const inj = await runner.sendSubAgentMessage(bgId, 'Use strict types');
      assert.equal(inj.mode, 'injected');
      const can = await rt.subagentManager.cancel(bgId);
      assert.equal(can.cancelled, true);
      assert.equal(rt.subagentManager.list(parentNodeId).some((r) => r.subagentId === bgId), false);
      assert.equal(rt.dagRepo.getWorkspaceGraph(rt.projectId).nodes.some((n) => n.id === bgId), false);
    } finally {
      rt.close();
      globalRegistry.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
