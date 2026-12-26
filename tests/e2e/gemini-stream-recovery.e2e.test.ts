/** @fileoverview Reproduction tests for Gemini thinking/auto streaming, timeouts, SSE keepalives & UI recovery. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { GeminiAdapter, type FetchLike } from '../../packages/llm-gateway/src/index.ts';
import { buildGeminiPayload } from '../../packages/llm-gateway/src/adapters/gemini.adapter.ts';
import { openStreamResponse, parseSseJsonLines } from '../../packages/llm-gateway/src/adapters/stream-parser.ts';
import { ControlPlaneServer } from '../../apps/desktop/src/server/http/control-plane-server.ts';
import { handleTurnSseStream } from '../../apps/desktop/src/server/http/sse-turn-route.ts';
import { installMockDom, MockDomNode } from './agenda4-workbench-governance.helpers.ts';

describe('Gemini streaming, thinking=auto & Quick Chat UI recovery', () => {
  it('1. GeminiAdapter: detects 3.x thinking, enables includeThoughts on auto, surfaces fetch cause & chunk errors', async () => {
    const mockFetch: FetchLike = async (url) => {
      if (String(url).endsWith('/models')) {
        return new Response(JSON.stringify({
          models: [
            { name: 'models/gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-3.8-flash-tts', displayName: 'Gemini 3.8 Flash TTS', supportedGenerationMethods: ['generateContent'] },
          ],
        }), { status: 200 });
      }
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('Headers Timeout Error'), { code: 'UND_ERR_HEADERS_TIMEOUT' }) });
    };
    const adapter = new GeminiAdapter({ resolveSecret: () => 'test-gem-key', fetchFn: mockFetch });
    const models = await adapter.discoverModels('k1');
    assert.equal(models.find((m) => m.modelId === 'gemini-3.8-flash')?.supportsThinking, true);
    assert.equal(models.find((m) => m.modelId === 'gemini-3.8-flash-tts'), undefined);
    const allModels = await adapter.discoverModels('k1', { includeNonChat: true });
    assert.equal(allModels.find((m) => m.modelId === 'gemini-3.8-flash-tts')?.supportsThinking, false);

    const g3Auto = buildGeminiPayload({ modelId: 'gemini-3.8-flash', role: 'planner', messages: [{ role: 'user', content: 'hi' }], thinkingLevel: 'auto' });
    assert.deepEqual((g3Auto.generationConfig as Record<string, unknown>)?.thinkingConfig, { includeThoughts: true });

    const g20Auto = buildGeminiPayload({ modelId: 'gemini-2.0-flash', role: 'planner', messages: [{ role: 'user', content: 'hi' }], thinkingLevel: 'auto' });
    assert.equal(g20Auto.generationConfig, undefined);

    await assert.rejects(async () => {
      for await (const _c of adapter.chatStream({ modelId: 'gemini-3.8-flash', role: 'planner', messages: [{ role: 'user', content: 'hi' }] }, 'k1')) { /* drain */ }
    }, /UND_ERR_HEADERS_TIMEOUT|Headers Timeout Error/);
  });

  it('2. openStreamResponse & parseSseJsonLines fail fast on headers/idle timeout & Gemini SSE error/block chunks', async () => {
    const hangFetch: FetchLike = (_u, init) => new Promise((_res, rej) => {
      init?.signal?.addEventListener('abort', () => rej(init.signal?.reason ?? new Error('aborted')), { once: true });
    });
    await assert.rejects(
      () => openStreamResponse(hangFetch, 'https://example.test/v1', { method: 'POST' }, 'gemini', undefined, 40),
      /timed out after 40ms/i,
    );

    const stalledBody = new ReadableStream<Uint8Array>({ start() { /* never enqueues or closes */ } });
    await assert.rejects(async () => {
      for await (const _e of parseSseJsonLines(stalledBody, undefined, 40)) { /* drain */ }
    }, /timed out after 40ms/i);

    const blockedSse = 'data: {"promptFeedback":{"blockReason":"SAFETY"}}\n\n';
    const blockedAdapter = new GeminiAdapter({
      resolveSecret: () => 'test-key',
      fetchFn: async () => new Response(blockedSse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    });
    await assert.rejects(async () => {
      for await (const _c of blockedAdapter.chatStream({ modelId: 'gemini-3.8-flash', role: 'planner', messages: [{ role: 'user', content: 'hi' }] }, 'k1')) { /* drain */ }
    }, /SAFETY|blocked/i);
  });

  it('3. ControlPlaneServer disables 5m requestTimeout & sse-turn-route emits keepalive heartbeats', async () => {
    const req = new EventEmitter() as EventEmitter & { socket?: { setTimeout(ms: number): void } };
    req.socket = { setTimeout: () => undefined };
    const chunks: string[] = [];
    const res = Object.assign(new EventEmitter(), {
      writableEnded: false,
      destroyed: false,
      writeHead: () => undefined,
      flushHeaders: () => undefined,
      write: (s: string) => { chunks.push(s); return true; },
      end: () => undefined,
    });
    const ok = handleTurnSseStream(req as never, res as never, 'run-1', { subscribe: () => () => undefined }, 25);
    assert.equal(ok, true);
    await new Promise((r) => setTimeout(r, 70));
    req.emit('close');
    assert.ok(chunks.some((c) => c.startsWith(':')), 'Expected SSE heartbeat comment');

    const root = mkdtempSync(join(tmpdir(), 'matrix-sse-'));
    const ws = join(root, 'ws'), gRoot = join(root, 'g');
    mkdirSync(ws, { recursive: true }); mkdirSync(gRoot, { recursive: true });
    const server = new ControlPlaneServer({ host: '127.0.0.1', port: 0, workspaceDir: ws, enableLiveHardware: false, globalDbPath: join(gRoot, 'global.db'), mcpGlobalPath: join(gRoot, 'mcp.json'), skillsGlobalDir: join(gRoot, 'skills'), agMemoryDataDir: join(gRoot, 'ag') });
    await server.start();
    try {
      const httpSrv = (server as unknown as { server?: { requestTimeout: number } }).server;
      assert.equal(httpSrv?.requestTimeout, 0);
    } finally { await server.stop(); rmSync(root, { recursive: true, force: true }); }
  });

  it('4. UI openTurnSseStream recovers from repeated CONNECTING errors & reconciles orphaned STREAMING turns', async () => {
    class MockES {
      static CONNECTING = 0; static OPEN = 1; static CLOSED = 2;
      readyState = 0; listeners = new Map<string, Array<(e: unknown) => void>>(); onerror: (() => void) | null = null;
      addEventListener(n: string, fn: (e: unknown) => void) { this.listeners.set(n, [...(this.listeners.get(n) ?? []), fn]); }
      close() { this.readyState = 2; }
    }
    const prevES = globalThis.EventSource;
    (globalThis as unknown as { EventSource: typeof MockES }).EventSource = MockES;
    try {
      const { openTurnSseStream } = await import('../../apps/desktop/src/ui/components/harness/harness-composer-helpers.js');
      let disconnects = 0;
      const es = openTurnSseStream({ runId: 'r1', liveTurn: { applyEvent: () => false }, isActive: () => true, onTerminal: () => undefined, onDisconnect: () => { disconnects += 1; } }) as unknown as MockES;
      for (let i = 0; i < 4; i++) es.onerror?.();
      assert.equal(disconnects, 1, 'Expected onDisconnect after repeated CONNECTING errors');
    } finally {
      (globalThis as unknown as { EventSource: typeof prevES }).EventSource = prevES;
    }

    installMockDom();
    (MockDomNode.prototype as unknown as { appendChild?: (n: MockDomNode) => MockDomNode }).appendChild = function (n: MockDomNode) { this.append(n); return n; };
    (MockDomNode.prototype as unknown as { value?: string; focus?: () => void }).value = '';
    (MockDomNode.prototype as unknown as { focus?: () => void }).focus = () => undefined;
    Object.defineProperty(MockDomNode.prototype, 'options', { configurable: true, get() { return this.children; } });
    const g = globalThis as unknown as { document: Record<string, unknown>; window?: unknown };
    g.document.createElementNS = (_ns: string, tag: string) => new MockDomNode(tag.toUpperCase());
    g.document.getElementById = () => null;
    g.window = { addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => true };

    const { mountNodeHarnessView } = await import('../../apps/desktop/src/ui/views/node-harness.view.js');
    const container = new MockDomNode('MAIN');
    await mountNodeHarnessView(container as never, {
      state: { harnessTarget: { mode: 'quick_chat', conversationId: 'imp-orphan' }, activeProvider: 'gemini', activeModelId: 'gemini-3.8-flash' },
      invokeIpc: async (ch: string) => {
        if (ch === 'quickChat:getTranscript') {
          return {
            conversation: { id: 'imp-orphan', title: 'Quick Chat', provider: 'gemini', modelId: 'gemini-3.8-flash' },
            transcript: [
              { id: 'u1', turnIndex: 0, role: 'user', status: 'COMPLETED', provider: 'gemini', modelId: 'gemini-3.8-flash', content: 'hi', attachments: [], skills: [], mcpTools: [], costUsd: 0, totalTokens: 0, createdAt: new Date().toISOString() },
              { id: 'a1', turnIndex: 1, role: 'assistant', status: 'STREAMING', provider: 'gemini', modelId: 'gemini-3.8-flash', content: '', reasoningText: '', attachments: [], skills: [], mcpTools: [], costUsd: 0, totalTokens: 0, createdAt: new Date().toISOString() },
            ],
          };
        }
        return { skills: [], rules: [], mcpServers: [], files: [], models: [] };
      },
      showToast: () => undefined, switchView: async () => undefined,
    });
    const textDump = (n: MockDomNode): string => [n.textContent, ...n.children.map(textDump)].join(' ');
    assert.ok(textDump(container).includes('INTERRUPTED'), 'Expected orphaned STREAMING turn without activeRunId to render INTERRUPTED rather than stuck STREAMING');

    const { createHarnessTrailController } = await import('../../apps/desktop/src/ui/components/harness/harness-stream-renderer.js');
    const trailHost = new MockDomNode('DIV');
    const tr = createHarnessTrailController(trailHost as never, {});
    const live = tr.beginStreamingTurn('t-err', 'gemini', 'gemini-3.8-flash');
    live.applyEvent({ eventType: 'turn_error', payload: { status: 'FAILED', error: 'gemini HTTP 503:\n{"error":"busy"}' } });
    const hasErrBox = (n: MockDomNode): boolean => n.classList.contains('harness-error-box') || n.children.some(hasErrBox);
    assert.ok(hasErrBox(trailHost), 'Expected multi-line errors to render inside .harness-error-box rather than .badge pill');
  });
});
