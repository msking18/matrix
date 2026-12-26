/**
 * @fileoverview Regression tests for Bugs 2, 3, 5, 6, and 7 in the agent runtime,
 * tool executor, capability/memory discovery, and OpenAI multi-step tool_calls.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureProjectMemoryInitialized } from '../../../packages/memory-bridge/src/index.ts';
import { toOpenAIChatMessages } from '../../../packages/llm-gateway/src/index.ts';
import { CustomizationsScanner } from '../src/server/customizations/customizations-scanner.ts';
import { WorkspaceRuntime } from '../src/server/workspace/workspace-runtime.ts';
import { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';
import { AgentTurnRunner } from '../src/server/turns/agent-turn-runner.ts';
import { buildAgentMessages } from '../src/server/turns/agent-turn-fallback.ts';
import { executeAgentTool } from '../src/server/turns/tools/agent-tools-executor.ts';
import { createComposerPalette, detectComposerTrigger } from '../src/ui/components/harness/composer-palette.js';
import type { PersistedTurnView, TurnStreamEvent } from '../src/ipc/harness-contracts.ts';

const mkTurn = (partial: Partial<PersistedTurnView>): PersistedTurnView => ({
  id: 't', turnIndex: 1, role: 'assistant', status: 'COMPLETED', provider: 'gemini', modelId: 'gemini-2.5-pro',
  content: 'ok', reasoningText: '', costUsd: 0, totalTokens: 1, createdAt: '2026-11-21T00:00:00Z', ...partial,
});

describe('Debugger Fixes (Bugs 2, 3, 5, 6, 7)', () => {
  it('buildAgentMessages excludes FAILED and ABORTED turns and includes project tool guidance', () => {
    const msgs = buildAgentMessages({ mode: 'project', prompt: 'next step' }, [
      mkTurn({ id: 't1', role: 'user', status: 'COMPLETED', content: 'hi' }),
      mkTurn({ id: 't2', role: 'assistant', status: 'FAILED', content: 'HTTP 404 bad error' }),
      mkTurn({ id: 't3', role: 'assistant', status: 'ABORTED', content: 'partial aborted' }),
      mkTurn({ id: 't4', role: 'assistant', status: 'COMPLETED', content: 'hello back' }),
    ]);
    assert.match(msgs[0].content, /write_file/);
    const contents = msgs.slice(1, -1).map((m) => m.content);
    assert.deepEqual(contents, ['hi', 'partial aborted\n\n[Interrupted by user before completion]', 'hello back']);
  });

  it('write_file, list_capabilities, and search_memory handle snapshots, MCPs, and bogus categories', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'matrix-dbg-tools-'));
    const agDir = mkdtempSync(join(tmpdir(), 'matrix-dbg-ag-'));
    const rt = new WorkspaceRuntime({ workspaceDir: ws, masterPassphrase: 'dbg-tools-secret', seedDemo: true });
    try {
      ensureProjectMemoryInitialized(ws, { dataRoot: agDir });
      const scanner = new CustomizationsScanner(ws, { agMemoryDataDir: agDir, mcpRegistry: rt.mcpRegistry });
      const ctx = {
        mode: 'project' as const, workspaceDir: rt.workspaceDir, projectId: rt.projectId,
        nodeId: 'node-route-2', turnId: 'turn-dbg-1', checkpointId: 'ckpt-dbg-1', dlpFirewall: rt.dlpFirewall,
        turnService: rt.turnService, provRepo: rt.provRepo, scanner, skillsManager: rt.skillsManager, mcpRegistry: rt.mcpRegistry,
      };
      const wRes = await executeAgentTool(ctx, { id: 'w1', name: 'write_file', arguments: { filePath: 'src/hello.ts', content: 'export const x = 1;\n' } });
      assert.equal(wRes.editedFile, 'src/hello.ts');
      assert.equal(readFileSync(join(ws, 'src', 'hello.ts'), 'utf8'), 'export const x = 1;\n');
      assert.equal(rt.turnService.rollbackCheckpoint({ nodeId: 'node-route-2', checkpointId: 'ckpt-dbg-1' }).rolledBack, true);
      assert.equal(existsSync(join(ws, 'src', 'hello.ts')), false);
      await assert.rejects(() => executeAgentTool({ ...ctx, mode: 'quick_chat' }, { id: 'w2', name: 'write_file', arguments: { filePath: 'a.txt', content: 'x' } }), /Quick Chat/);

      const cap = JSON.parse((await executeAgentTool(ctx, { id: 'c1', name: 'list_capabilities', arguments: {} })).output);
      assert.ok(cap.tools.includes('write_file') && cap.tools.includes('list_capabilities'));
      assert.ok(Array.isArray(cap.skills) && Array.isArray(cap.mcpServers));

      const mem = JSON.parse((await executeAgentTool(ctx, { id: 'm1', name: 'search_memory', arguments: { category: 'mcp' } })).output);
      assert.equal(mem.projectInitialized, true);
      assert.ok(mem.projectSummary.length >= 1);
      assert.ok(mem.projectSummary.some((s: { slug: string }) => s.slug === 'tech-stack'));
    } finally {
      rt.close();
      rmSync(ws, { recursive: true, force: true });
      rmSync(agDir, { recursive: true, force: true });
    }
  });

  it('AgentTurnRunner retries without tools on 404 tool-use error and omits tools upfront when supportsTools=false', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'matrix-dbg-run-'));
    const gDir = mkdtempSync(join(tmpdir(), 'matrix-dbg-glob-'));
    const rt = new WorkspaceRuntime({ workspaceDir: ws, masterPassphrase: 'dbg-run-secret', seedDemo: true });
    const globalRegistry = new GlobalRegistryService({ globalDbPath: join(gDir, 'global.db') });
    const reqBodies: Array<Record<string, unknown>> = [];
    const sseOk = (txt: string) => new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: txt } }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } })}\n\ndata: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    try {
      rt.keysRepo.upsertKey({
        id: 'key-or-live', provider: 'openrouter', label: 'Live OR', encryptedKey: rt.enclave.encryptSecret('sk-or-v1-live-test-key'),
        keyHint: '...test', dailyBudgetUsd: 10, monthlyBudgetUsd: 100, alertThresholdPct: 0.8, hardStopOnLimit: true, status: 'ACTIVE', createdAt: new Date().toISOString(),
      });
      const runner = new AgentTurnRunner({
        globalRegistry,
        getActiveWorkspace: () => ({
          workspaceDir: rt.workspaceDir, projectId: rt.projectId, dagRepo: rt.dagRepo,
          turnsRepo: rt.turnsRepo, usageRepo: rt.usageRepo, provRepo: rt.provRepo, keysRepo: rt.keysRepo, enclave: rt.enclave,
          dlpFirewall: rt.dlpFirewall, turnService: rt.turnService, scanner: rt.scanner, skillsManager: rt.skillsManager,
          mcpRegistry: rt.mcpRegistry, getSettings: () => rt.workspaceService.getSettings(),
        }),
        fetchFn: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          reqBodies.push(body);
          if (body.model === 'nous/hermes-no-tools:free' && Array.isArray(body.tools)) {
            return new Response(JSON.stringify({ error: { message: 'No endpoints found that support tool use.' } }), { status: 404 });
          }
          return sseOk('Chat-only OK');
        },
      });
      const run1 = await runner.startTurn({ mode: 'project', nodeId: 'node-route-2', provider: 'openrouter', modelId: 'nous/hermes-no-tools:free', prompt: 'hello' });
      const evts1: TurnStreamEvent[] = [];
      await new Promise<void>((resolve) => { runner.subscribe(run1.runId!, (e) => { evts1.push(e); if (e.eventType === 'turn_completed' || e.eventType === 'turn_error') resolve(); }); });
      assert.equal(evts1.some((e) => e.eventType === 'status' && e.payload.state === 'TOOLS_UNSUPPORTED_FALLBACK'), true);
      assert.equal(evts1.at(-1)?.eventType, 'turn_completed');
      assert.equal(reqBodies.length, 2);
      assert.ok(Array.isArray(reqBodies[0].tools) && reqBodies[1].tools === undefined);

      reqBodies.length = 0;
      rt.keysRepo.upsertDiscoveredModel({
        id: 'key-or-live::gemma-chat-only', apiKeyId: 'key-or-live', provider: 'openrouter', modelId: 'gemma-chat-only',
        displayName: 'Gemma Chat Only', contextWindow: 8192, supportsTools: false, supportsThinking: false, supportsCaching: false,
        supportsVision: false, isLoadedInVram: false, inputCostPer1mUsd: 0, outputCostPer1mUsd: 0, cachedReadCostPer1mUsd: 0, lastDiscoveredAt: new Date().toISOString(),
      });
      const run2 = await runner.startTurn({ mode: 'project', nodeId: 'node-route-2', provider: 'openrouter', modelId: 'gemma-chat-only', prompt: 'hi' });
      await new Promise<void>((resolve) => { runner.subscribe(run2.runId!, (e) => { if (e.eventType === 'turn_completed' || e.eventType === 'turn_error') resolve(); }); });
      assert.equal(reqBodies.length, 1);
      assert.equal(reqBodies[0].tools, undefined);
    } finally {
      rt.close(); globalRegistry.close();
      rmSync(ws, { recursive: true, force: true }); rmSync(gDir, { recursive: true, force: true });
    }
  });

  it('toOpenAIChatMessages includes tool_calls on assistant messages', () => {
    const wire = toOpenAIChatMessages([
      { role: 'user', content: 'check' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'tc-1', name: 'read_file', arguments: { filePath: 'a.ts' } }] },
      { role: 'tool', toolCallId: 'tc-1', toolName: 'read_file', content: '1: hi' },
    ]);
    assert.equal(Array.isArray(wire[1].tool_calls), true);
    assert.deepEqual((wire[1].tool_calls as Array<Record<string, unknown>>)[0], {
      id: 'tc-1', type: 'function', function: { name: 'read_file', arguments: '{"filePath":"a.ts"}' },
    });
  });

  it('composer-palette populates skills for / triggers at start, mid-prompt, >24 skills, and async catalog load', async () => {
    assert.deepEqual(detectComposerTrigger('/deb', 4), { trigger: '/', query: 'deb', start: 0, end: 4 });
    assert.deepEqual(detectComposerTrigger('diagnose with /deb', 18), { trigger: '/', query: 'deb', start: 14, end: 18 });
    assert.equal(detectComposerTrigger('see https://x.dev/a', 19), null);

    const mkEl = (tag: string) => {
      const n: Record<string, unknown> = {
        tagName: tag.toUpperCase(), className: '', textContent: '', value: '', selectionStart: 0,
        children: [] as unknown[], attrs: {} as Record<string, string>,
        classList: { s: new Set<string>(), add(...c: string[]) { c.forEach((x) => this.s.add(x)); }, remove(...c: string[]) { c.forEach((x) => this.s.delete(x)); }, toggle(c: string, f?: boolean) { if (f === undefined ? !this.s.has(c) : f) this.s.add(c); else this.s.delete(c); }, contains(c: string) { return this.s.has(c); } },
        setAttribute(k: string, v: string) { (this.attrs as Record<string, string>)[k] = v; },
        addEventListener() {},
        append(...kids: unknown[]) { (this.children as unknown[]).push(...kids); },
        replaceChildren(...kids: unknown[]) { this.children = [...kids]; },
      };
      return n;
    };
    const prevDoc = (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).document = { createElement: mkEl };
    try {
      const skills = Array.from({ length: 30 }, (_, i) => ({ name: `skill-${i}`, description: `Skill desc ${i}`, source: 'global' }));
      skills.push({ name: 'debugger', description: 'Root cause specialist', source: 'global' });
      const ctx = { state: { skills: [] as typeof skills, mcpServers: [], automations: [] }, invokeIpc: async () => ({ skills, mcpServers: [] }) };
      const textarea = Object.assign(mkEl('textarea'), { value: 'use /', selectionStart: 5 }) as unknown as HTMLTextAreaElement;
      const palette = createComposerPalette({ textarea, mode: 'quick_chat', ctx, onPick: () => {} });
      palette.refresh();
      assert.equal(palette.isOpen(), true);
      await new Promise((r) => setTimeout(r, 10));
      const labels = ((palette.el as unknown as { children: Array<{ children: Array<{ children: Array<{ children: Array<{ textContent: string }> }> }> }> }).children[1].children)
        .map((btn) => btn.children[0].children[0].textContent);
      assert.ok(labels.includes('/skill-29'), 'includes skills beyond index 24');
      assert.ok(labels.includes('/debugger'), 'populates skills on mid-prompt / trigger after async catalog load');
    } finally { (globalThis as Record<string, unknown>).document = prevDoc; }
  });
});
