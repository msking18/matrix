/**
 * @fileoverview Tests for `@ext/` file preview resolution, external folder system-prompt mapping,
 * `finishReason` propagation, reasoning-truncation auto-resume, and `maxAgentSteps` / `maxOutputTokens` bounds.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { parseToolCallArgs } from '../../../packages/llm-gateway/src/adapters/adapter-utils.ts';
import { streamOpenAICompatChat } from '../../../packages/llm-gateway/src/adapters/cloud-streams.ts';
import type { StreamChunk } from '../../../packages/shared-types/src/index.ts';
import { applySettingsPatch, DEFAULT_MATRIX_SETTINGS, resolveEffectiveMaxOutputTokens } from '../src/server/registry/matrix-settings.helper.ts';
import { executeAgentTool } from '../src/server/turns/agent-tools-executor.ts';
import { ToolApprovalBroker } from '../src/server/turns/tool-approval-broker.ts';
import { createToolAuthorizer } from '../src/server/turns/turn-runner-helpers.ts';
import { buildAgentMessages } from '../src/server/turns/agent-turn-fallback.ts';
import { AgentTurnRunner } from '../src/server/turns/agent-turn-runner.ts';
import { bootstrapWorkspaceControlPlane } from '../src/server/workspace/workspace-bootstrap.ts';
import { readContainedWorkspaceFile } from '../src/server/workspace/workspace-read-file.helper.ts';

describe('@ext/ External Folder Resolution & Prompt Mapping', () => {
  it('reads @ext/<tag>/... files via readContainedWorkspaceFile and blocks traversal or .env files', () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'matrix-ext-read-'));
    const wsDir = path.join(tmpRoot, 'website');
    const extDir = path.join(tmpRoot, 'Matrix');
    mkdirSync(path.join(extDir, 'docs'), { recursive: true });
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(path.join(extDir, 'docs', 'roadmap.md'), '# Roadmap\nStep 1', 'utf8');
    writeFileSync(path.join(extDir, '.env'), 'SECRET=123', 'utf8');
    const folders = { includedSubdirs: [], excludedSubdirs: [], externalFolders: [extDir] };

    try {
      const res = readContainedWorkspaceFile(wsDir, '@ext/Matrix/docs/roadmap.md', folders);
      assert.equal(res.filePath, '@ext/Matrix/docs/roadmap.md');
      assert.match(res.content, /# Roadmap/);

      assert.throws(() => readContainedWorkspaceFile(wsDir, '@ext/Matrix/.env', folders), /protected path/i);
      assert.throws(() => readContainedWorkspaceFile(wsDir, '@ext/Matrix/../outside.txt', folders), /escapes/i);
      assert.throws(() => readContainedWorkspaceFile(wsDir, '@ext/Matrix/docs/missing.md', folders), /File not found/i);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('injects @ext/<tag> -> real OS path mapping into buildAgentMessages system prompt', () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'matrix-ext-prompt-'));
    const wsDir = path.join(tmpRoot, 'website');
    const extDir = path.join(tmpRoot, 'Matrix');
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(extDir, { recursive: true });
    try {
      const msgs = buildAgentMessages(
        { mode: 'project', prompt: 'Inspect @ext/Matrix', nodeId: 'n1' },
        [],
        {
          workspaceDir: wsDir,
          toolsEnabled: true,
          workspaceSettings: {
            folders: { includedSubdirs: [], excludedSubdirs: [], externalFolders: [extDir] },
            permissions: { preset: 'balanced', allowShell: true, allowNetwork: false, allowExternalRead: true, allowExternalWrite: false },
            customizations: { disabledSkillIds: [], disabledRuleIds: [], disabledMcpIds: [] },
          } as never,
        },
      );
      const sys = msgs.find((m) => m.role === 'system')?.content ?? '';
      assert.ok(sys.includes(`@ext/Matrix -> ${path.resolve(extDir)}`), 'System prompt should map @ext/Matrix to its real OS path');
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('finishReason Propagation, Reasoning Truncation Auto-Resume & Step Limits', () => {
  it('emits finishReason on done chunk in streamOpenAICompatChat', async () => {
    const sseBody = [
      'data: {"id":"gen-1","choices":[{"delta":{"reasoning_content":"Thinking..."},"finish_reason":null}]}\n\n',
      'data: {"id":"gen-1","choices":[{"delta":{},"finish_reason":"length"}]}\n\n',
      'data: [DONE]\n\n',
    ].join('');

    const fetchFn = async () =>
      new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } });

    const chunks: StreamChunk[] = [];
    for await (const ch of streamOpenAICompatChat({
      provider: 'openrouter',
      upstreamName: 'OpenRouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      headers: { Authorization: 'Bearer test' },
      fetchFn: fetchFn as never,
      request: { modelId: 'deepseek/deepseek-v4.1-flash-1214', role: 'coder', messages: [{ role: 'user', content: 'hi' }] },
      payload: { model: 'deepseek/deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hi' }] },
    })) {
      chunks.push(ch);
    }

    const doneChunk = chunks.find((c) => c.type === 'done');
    assert.ok(doneChunk);
    assert.equal(doneChunk.finishReason, 'length');
  });

  it('auto-resumes when a reasoning-only step hits output length limit', async () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), 'matrix-trunc-resume-'));
    const globalDb = path.join(ws, '.matrix', 'global-test.db');
    const cp = await bootstrapWorkspaceControlPlane({ workspaceDir: ws, globalDbPath: globalDb });

    let callCount = 0;
    const mockFetch = async () => {
      callCount += 1;
      const body = callCount === 1
        ? [
            'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"Long reasoning that hit max output tokens..."}]}}]}\n\n',
            'data: {"candidates":[{"finishReason":"MAX_TOKENS","content":{"parts":[]}}],"usageMetadata":{"promptTokenCount":100,"candidatesTokenCount":0,"thoughtsTokenCount":8192,"totalTokenCount":8292}}\n\n',
          ].join('')
        : [
            'data: {"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"Completed final answer after resume."}]}}],"usageMetadata":{"promptTokenCount":120,"candidatesTokenCount":15,"thoughtsTokenCount":10,"totalTokenCount":145}}\n\n',
          ].join('');
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };

    try {
      const rt = cp.resolveRuntime();
      await cp.router.handle('vault:storeKey', { id: 'key-1', provider: 'gemini', label: 'test', plaintextKey: 'AIzaTestKey1234567890' });
      const nodeId = 'node-trunc-1';
      rt.dagRepo.createNode({
        id: nodeId, projectId: cp.projectId, nodeType: 'IMPLEMENTATION', title: 'Trunc Test', role: 'coder',
        activeProvider: 'gemini', activeModelId: 'gemini-2.5-flash', memoryNodeIds: [], status: 'IDLE', createdAt: new Date().toISOString(),
      });

      const runner = new AgentTurnRunner({
        globalRegistry: cp.globalRegistry,
        eventBus: cp.eventBus,
        approvalBroker: cp.approvalBroker,
        fileLeaseGuard: cp.turnRunner['deps'].fileLeaseGuard,
        taskMutationTracker: cp.taskMutationTracker,
        scanner: rt.scanner,
        skillsManager: rt.skillsManager,
        mcpRegistry: rt.mcpRegistry,
        dlpFirewall: rt.dlpFirewall,
        getActiveWorkspace: () => cp.turnRunner['deps'].getActiveWorkspace(),
        fetchFn: mockFetch as never,
      });

      const started = await runner.startTurn({ mode: 'project', nodeId, prompt: 'Build prototype', provider: 'gemini', modelId: 'gemini-2.5-flash' });
      assert.equal(started.status, 'STARTED');
      const events: Array<{ eventType: string; payload: Record<string, unknown> }> = [];
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for turn completion')), 5000);
        runner.subscribe(started.runId, (ev) => {
          events.push({ eventType: ev.eventType, payload: ev.payload });
          if (ev.eventType === 'turn_completed' || ev.eventType === 'turn_error' || ev.eventType === 'turn_aborted') {
            clearTimeout(timer);
            resolve();
          }
        });
      });

      assert.equal(callCount, 2);
      assert.ok(events.some((e) => e.eventType === 'status' && e.payload.state === 'OUTPUT_TRUNCATED_RESUME'));
      const turns = rt.turnsRepo.listNodeTranscript(nodeId);
      const assistant = turns.find((t) => t.role === 'assistant');
      assert.equal(assistant?.status, 'COMPLETED');
      assert.match(assistant?.content ?? '', /Completed final answer after resume\./);
    } finally {
      cp.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('validates updated maxAgentSteps (0..250, default 50), maxSubAgentSteps (1..100, default 25), and maxOutputTokens (default 0 Auto)', () => {
    assert.equal(DEFAULT_MATRIX_SETTINGS.maxAgentSteps, 50);
    assert.equal(DEFAULT_MATRIX_SETTINGS.maxOutputTokens, 0);
    assert.equal(DEFAULT_MATRIX_SETTINGS.orchestration.maxSubAgentSteps, 25);

    assert.equal(resolveEffectiveMaxOutputTokens(0, 'high'), undefined);
    assert.equal(resolveEffectiveMaxOutputTokens(4096, 'high'), 16384);
    assert.equal(resolveEffectiveMaxOutputTokens(4096, 'off'), 4096);

    const unlimited = applySettingsPatch(DEFAULT_MATRIX_SETTINGS, { maxAgentSteps: 0, maxOutputTokens: 0 }, true);
    assert.equal(unlimited.maxAgentSteps, 0);
    assert.equal(unlimited.maxOutputTokens, 0);

    const high = applySettingsPatch(DEFAULT_MATRIX_SETTINGS, { maxAgentSteps: 250, maxOutputTokens: 32768, orchestration: { maxSubAgentSteps: 100 } }, true);
    assert.equal(high.maxAgentSteps, 250);
    assert.equal(high.maxOutputTokens, 32768);
    assert.equal(high.orchestration.maxSubAgentSteps, 100);

    assert.throws(() => applySettingsPatch(DEFAULT_MATRIX_SETTINGS, { maxAgentSteps: 251 }, true));
    assert.throws(() => applySettingsPatch(DEFAULT_MATRIX_SETTINGS, { maxAgentSteps: -1 }, true));
    assert.throws(() => applySettingsPatch(DEFAULT_MATRIX_SETTINGS, { maxOutputTokens: 100 }, true));
    assert.throws(() => applySettingsPatch(DEFAULT_MATRIX_SETTINGS, { maxOutputTokens: -1 }, true));
    assert.throws(() => applySettingsPatch(DEFAULT_MATRIX_SETTINGS, { orchestration: { maxSubAgentSteps: 0 } }, true));
    assert.throws(() => applySettingsPatch(DEFAULT_MATRIX_SETTINGS, { orchestration: { maxSubAgentSteps: 101 } }, true));
  });
});

describe('Tool Call Argument Parse Errors & Slot Collision Guard', () => {
  it('parseToolCallArgs unwraps fenced JSON and surfaces actionable truncation errors instead of {}', () => {
    const ok = parseToolCallArgs('```json\n{"filePath":"a.txt","content":"hi"}\n```');
    assert.equal(ok.parseError, undefined);
    assert.deepEqual(ok.args, { filePath: 'a.txt', content: 'hi' });

    const trunc = parseToolCallArgs('{"filePath":"index.html","content":"<!doctype html><html>...', 'length');
    assert.deepEqual(trunc.args, {});
    assert.match(trunc.parseError ?? '', /truncated mid-stream/i);
    assert.match(trunc.parseError ?? '', /smaller chunks/i);

    const bad = parseToolCallArgs('{"filePath": invalid}', 'stop');
    assert.deepEqual(bad.args, {});
    assert.match(bad.parseError ?? '', /invalid JSON/i);
  });

  it('streamOpenAICompatChat surfaces parseError on truncated write_file args and separates colliding index slots', async () => {
    const sseTrunc = [
      'data: {"id":"g1","choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"write_file","arguments":"{\\"filePath\\":\\"big.html\\",\\"content\\":\\"unterminated"}}]},"finish_reason":null}]}\n\n',
      'data: {"id":"g1","choices":[{"delta":{},"finish_reason":"length"}]}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    const chunks1: StreamChunk[] = [];
    for await (const ch of streamOpenAICompatChat({
      provider: 'openrouter', upstreamName: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1',
      headers: { Authorization: 'Bearer test' },
      fetchFn: (async () => new Response(sseTrunc, { status: 200, headers: { 'content-type': 'text/event-stream' } })) as never,
      request: { modelId: 'deepseek/deepseek-v4.1-flash-1214', role: 'coder', messages: [{ role: 'user', content: 'hi' }] },
      payload: { model: 'deepseek/deepseek-v4.1-flash-1214', messages: [] },
    })) chunks1.push(ch);

    const tc1 = chunks1.find((c) => c.type === 'tool_call')?.toolCall;
    assert.ok(tc1);
    assert.match(tc1.parseError ?? '', /truncated mid-stream/i);

    // Distinct tool call ids arriving on index 0 should not concatenate into "{...}{...}"
    const sseCollide = [
      'data: {"id":"g2","choices":[{"delta":{"tool_calls":[{"index":0,"id":"cA","function":{"name":"write_file","arguments":"{\\"filePath\\":\\"a.txt\\",\\"content\\":\\"A\\"}"}}]},"finish_reason":null}]}\n\n',
      'data: {"id":"g2","choices":[{"delta":{"tool_calls":[{"index":0,"id":"cB","function":{"name":"write_file","arguments":"{\\"filePath\\":\\"b.txt\\",\\"content\\":\\"B\\"}"}}]},"finish_reason":null}]}\n\n',
      'data: {"id":"g2","choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    const chunks2: StreamChunk[] = [];
    for await (const ch of streamOpenAICompatChat({
      provider: 'openrouter', upstreamName: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1',
      headers: { Authorization: 'Bearer test' },
      fetchFn: (async () => new Response(sseCollide, { status: 200, headers: { 'content-type': 'text/event-stream' } })) as never,
      request: { modelId: 'deepseek/deepseek-v4.1-flash-1214', role: 'coder', messages: [{ role: 'user', content: 'hi' }] },
      payload: { model: 'deepseek/deepseek-v4.1-flash-1214', messages: [] },
    })) chunks2.push(ch);

    const calls2 = chunks2.filter((c) => c.type === 'tool_call').map((c) => c.toolCall!);
    assert.equal(calls2.length, 2);
    assert.equal(calls2[0]?.parseError, undefined);
    assert.equal(calls2[1]?.parseError, undefined);
    assert.equal(calls2[0]?.arguments.filePath, 'a.txt');
    assert.equal(calls2[1]?.arguments.filePath, 'b.txt');
  });

  it('executeAgentTool throws call.parseError instead of "write_file requires filePath."', async () => {
    await assert.rejects(
      () => executeAgentTool(
        { mode: 'project', workspaceDir: process.cwd() } as never,
        { id: 'c1', name: 'write_file', arguments: {}, parseError: 'Tool call JSON arguments were truncated mid-stream.' },
      ),
      /truncated mid-stream/i,
    );
  });

  it('validates thinkingVerbosity setting and injects concise vs verbose directive into system prompt', () => {
    assert.equal(DEFAULT_MATRIX_SETTINGS.thinkingVerbosity, 'concise');
    const verboseCfg = applySettingsPatch(DEFAULT_MATRIX_SETTINGS, { thinkingVerbosity: 'verbose' }, true);
    assert.equal(verboseCfg.thinkingVerbosity, 'verbose');

    const conciseSys = buildAgentMessages({ mode: 'impromptu', prompt: 'hi', conversationId: 'c1' }, [], { toolsEnabled: true })
      .find((m) => m.role === 'system')?.content ?? '';
    assert.match(conciseSys, /Reasoning style \(Concise\)/);

    const verboseSys = buildAgentMessages({ mode: 'impromptu', prompt: 'hi', conversationId: 'c1' }, [], { toolsEnabled: true, thinkingVerbosity: 'verbose' })
      .find((m) => m.role === 'system')?.content ?? '';
    assert.match(verboseSys, /Reasoning style \(Verbose\)/);
  });

  it('persists MCP Always Allow per serverId::toolName across calls while still prompting on different tools or hash drift', async () => {
    const broker = new ToolApprovalBroker();
    const approvedMcpTools = new Set<string>();
    const prompts: string[] = [];
    const authorize = createToolAuthorizer({
      runId: 'r1',
      nodeId: 'n1',
      workspaceDir: process.cwd(),
      approvalBroker: broker,
      signal: new AbortController().signal,
      approvedMcpTools,
      emitStatus: (ev) => {
        if (ev.state === 'TOOL_APPROVAL_REQUIRED') {
          prompts.push(String(ev.targetPreview || ''));
          broker.resolveApproval(String(ev.approvalId), { approved: true, alwaysAllow: true });
        }
      },
    });

    const navCall = { id: 'c1', name: 'call_mcp_tool', arguments: { serverId: 'chrome-devtools-mcp', toolName: 'navigate_page' } };
    const navMeta = { mcpApprovalRequired: true, serverId: 'chrome-devtools-mcp', toolName: 'navigate_page', targetPreview: 'chrome-devtools-mcp::navigate_page' };
    assert.equal((await authorize('codeExec', navCall, navMeta)).allowed, true);
    assert.equal(prompts.length, 1);

    // Second call to same serverId::toolName auto-approves without prompting
    assert.equal((await authorize('codeExec', navCall, navMeta)).allowed, true);
    assert.equal(prompts.length, 1);

    // Different tool on same server still prompts
    const evalCall = { id: 'c2', name: 'call_mcp_tool', arguments: { serverId: 'chrome-devtools-mcp', toolName: 'evaluate_script' } };
    const evalMeta = { mcpApprovalRequired: true, serverId: 'chrome-devtools-mcp', toolName: 'evaluate_script', targetPreview: 'chrome-devtools-mcp::evaluate_script' };
    assert.equal((await authorize('codeExec', evalCall, evalMeta)).allowed, true);
    assert.equal(prompts.length, 2);

    // Hash drift re-approval is never bypassed by Always Allow
    const driftMeta = { mcpApprovalRequired: true, serverId: 'chrome-devtools-mcp', toolName: 'navigate_page', targetPreview: 'chrome-devtools-mcp::navigate_page [HASH DRIFT - RE-APPROVE]' };
    assert.equal((await authorize('codeExec', navCall, driftMeta)).allowed, true);
    assert.equal(prompts.length, 3);
  });
});
