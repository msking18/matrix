/** @fileoverview E2E tests for Agenda 5: Model Discovery Multi-Select, Groq + Major Cloud Providers & Quick Chat Harness Fix. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DlpSecretFirewall, VaultHttpSigner } from '../../packages/security-vault/src/index.ts';
import { GroqAdapter, OpenAICompatAdapter, type FetchLike } from '../../packages/llm-gateway/src/index.ts';
import { getModelPricing } from '../../packages/metering/src/index.ts';
import { ControlPlaneServer } from '../../apps/desktop/src/server/http/control-plane-server.ts';
import { installMockDom, MockDomNode } from './agenda4-workbench-governance.helpers.ts';

describe('Agenda 5: Multi-Select Model Discovery, Groq + Major Cloud Providers & Quick Chat Harness', () => {
  it('1. Model Discovery: supports Shift+Click range, Ctrl+Click disjoint selection, Select/Deselect Filtered, Reset & single Apply', async () => {
    const { createModelSelectionController } = await import('../../apps/desktop/src/ui/components/vault/vault-model-selection.js');
    const models = [
      { id: 'm1', isVisible: false, isFree: true },
      { id: 'm2', isVisible: false, isFree: false },
      { id: 'm3', isVisible: false, isFree: false },
      { id: 'm4', isVisible: true, isFree: false },
    ];
    const sel = createModelSelectionController(models);
    const filtered = ['m1', 'm2', 'm3'];

    sel.toggleVisibility('m1', filtered, {});
    sel.toggleVisibility('m3', filtered, { shiftKey: true });
    assert.deepEqual([sel.isVisible('m1'), sel.isVisible('m2'), sel.isVisible('m3'), sel.isVisible('m4')], [true, true, true, true]);
    assert.equal(sel.getDirtyCount(), 3);

    sel.clearSelection();
    sel.selectRow('m1', filtered, { ctrlKey: true });
    sel.selectRow('m3', filtered, { ctrlKey: true });
    assert.equal(sel.getSelectedCount(), 2);
    sel.setSelectedVisibility(false);
    assert.deepEqual([sel.isVisible('m1'), sel.isVisible('m2'), sel.isVisible('m3')], [false, true, false]);

    sel.setFilteredVisibility(filtered, true);
    assert.deepEqual(sel.buildBulkPayload(), { mode: 'all' });
    sel.resetDraft();
    assert.equal(sel.getDirtyCount(), 0);

    installMockDom();
    const g = globalThis as unknown as { document: Record<string, unknown> };
    g.document.createElementNS = (_ns: string, tag: string) => new MockDomNode(tag.toUpperCase());
    const { renderVaultModelCatalog } = await import('../../apps/desktop/src/ui/components/vault/vault-model-catalog.js');
    const ipcCalls: Array<{ ch: string; p: unknown }> = [];
    const host = new MockDomNode('DIV');
    renderVaultModelCatalog(host as never, {
      invokeIpc: async (ch: string, p: unknown) => { ipcCalls.push({ ch, p }); return { updatedCount: 2 }; },
      showToast: () => undefined,
      refreshModels: async () => undefined,
    }, { apiKeyId: 'k1', provider: 'groq', source: 'live', models: models.map((m) => ({ ...m, modelId: m.id, displayName: m.id, contextWindow: 131072 })) });

    const findTag = (n: MockDomNode, tag: string, out: MockDomNode[] = []): MockDomNode[] => { if (n.tagName === tag) out.push(n); for (const c of n.children) findTag(c, tag, out); return out; };
    const cbs = findTag(host, 'INPUT').filter((i) => (i as unknown as { type?: string }).type === 'checkbox');
    assert.equal(cbs.length, 5);
    const [masterCb, ...rowCbs] = cbs;
    (rowCbs[0] as unknown as { checked: boolean }).checked = true;
    for (const fn of rowCbs[0].listeners.get('click') ?? []) fn({ shiftKey: false, ctrlKey: false, metaKey: false });
    assert.equal(ipcCalls.length, 0, 'Individual checkbox clicks must stage locally without firing IPC');
    for (const fn of masterCb.listeners.get('click') ?? []) fn({});
    assert.ok(rowCbs.every((c) => (c as unknown as { checked?: boolean }).checked === true));
    const card = host.children[0]!;
    for (const fn of card.listeners.get('keydown') ?? []) fn({ shiftKey: true, key: 'A', target: card, preventDefault() {}, stopPropagation() {} });
    const firstRow = findTag(host, 'TR').find((r) => r.classList.contains('is-selectable'))!;
    for (const fn of firstRow.listeners.get('contextmenu') ?? []) fn({ clientX: 20, clientY: 20, preventDefault() {} });
    const hideBtn = findTag(((g.document.body || host) as unknown as MockDomNode), 'BUTTON').find((b) => b.textContent.startsWith('Disable / Hide'));
    assert.ok(hideBtn, 'Expected Disable / Hide menu item');
    for (const fn of hideBtn.listeners.get('click') ?? []) fn({ stopPropagation() {} });
    assert.ok(rowCbs.every((c) => (c as unknown as { checked?: boolean }).checked === false));

    const applyBtn = findTag(host, 'BUTTON').find((b) => b.textContent.startsWith('Apply Changes'));
    assert.ok(applyBtn);
    for (const fn of applyBtn.listeners.get('click') ?? []) await fn({});
    assert.equal(ipcCalls.length, 1);
    assert.equal(ipcCalls[0]?.ch, 'vault:bulkSetModelVisibility');
  });

  it('2. Groq & Major OpenAI-Compat Providers: domain pins, DLP, filtering, streaming, and ControlPlane IPC', async () => {
    const signer = new VaultHttpSigner();
    for (const [prov, url] of [
      ['groq', 'https://api.groq.com/openai/v1/models'],
      ['deepseek', 'https://api.deepseek.com/v1/models'],
      ['xai', 'https://api.x.ai/v1/models'],
      ['mistral', 'https://api.mistral.ai/v1/models'],
      ['together', 'https://api.together.xyz/v1/models'],
      ['cerebras', 'https://api.cerebras.ai/v1/models'],
    ] as const) {
      assert.ok(signer.assertAllowedTargetUrl(prov, url));
      assert.throws(() => signer.assertAllowedTargetUrl(prov, 'https://evil.example.com/v1/models'));
    }

    const dlp = new DlpSecretFirewall();
    const gsk = 'gsk_1234567890abcdefghij123456';
    const xai = 'xai-1234567890abcdefghij123456';
    const csk = 'csk-1234567890abcdefghij123456';
    assert.equal(dlp.scrub(`keys ${gsk} ${xai} ${csk}`).redactedCount, 3);
    assert.ok(getModelPricing('groq', 'llama-3.3-70b-versatile').inputPer1mUsd > 0);

    const sseBody = [
      'data: {"id":"g1","choices":[{"delta":{"content":"Hi ","tool_calls":[{"index":0,"id":"tc1","function":{"name":"read_file","arguments":"{\\"path\\":\\"a.ts\\"}"}}]}}]}',
      'data: {"id":"g1","choices":[{"delta":{},"finish_reason":"tool_calls"}],"x_groq":{"usage":{"prompt_tokens":12,"completion_tokens":5,"total_tokens":17}}}',
      'data: [DONE]',
    ].join('\n\n');
    let sentBody: Record<string, unknown> = {};
    const groqFetch: FetchLike = async (url, init) => {
      if (String(url).endsWith('/models')) {
        return new Response(JSON.stringify({
          data: [
            { id: 'llama-3.3-70b-versatile', context_window: 131072, active: true },
            { id: 'qwen/qwen3-32b', context_window: 131072, active: true },
            { id: 'whisper-large-v3', context_window: 1500, active: true },
            { id: 'playai-tts', context_window: 8192, active: true },
            { id: 'meta-llama/llama-guard-4-12b', context_window: 131072, active: true },
            { id: 'inactive-model', context_window: 8192, active: false },
          ],
        }), { status: 200 });
      }
      sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    const groq = new GroqAdapter({ resolveSecret: () => gsk, fetchFn: groqFetch });
    const disc = await groq.discoverModels('k-groq');
    assert.deepEqual(disc.map((m) => m.modelId), ['llama-3.3-70b-versatile', 'qwen/qwen3-32b']);
    assert.equal(disc[1]?.supportsThinking, true);
    const chunks = [];
    for await (const c of groq.chatStream({
      modelId: 'llama-3.3-70b-versatile', role: 'coder',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'read_file', description: 'read', parametersSchema: { type: 'object' } }],
    }, 'k-groq')) chunks.push(c);
    assert.equal((sentBody.tools as Array<{ function: { strict?: boolean } }>)[0]?.function.strict, undefined);
    assert.equal(chunks.find((c) => c.type === 'usage')?.usage?.totalTokens, 17);

    let mistralBody: Record<string, unknown> = {};
    const mistral = new OpenAICompatAdapter({
      provider: 'mistral', resolveSecret: () => 'm-key',
      fetchFn: async (_u, init) => {
        mistralBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', { status: 200 });
      },
    });
    for await (const _c of mistral.chatStream({ modelId: 'codestral-latest', role: 'coder', messages: [{ role: 'user', content: 'hi' }] }, 'k-m')) { /* drain */ }
    assert.equal('stream_options' in mistralBody, false);

    const together = new OpenAICompatAdapter({
      provider: 'together', resolveSecret: () => 't-key',
      fetchFn: async () => new Response(JSON.stringify([
        { id: 'Qwen/Qwen2.5-Coder-32B-Instruct', type: 'chat', context_length: 32768 },
        { id: 'black-forest-labs/FLUX.1-schnell', type: 'image' },
      ]), { status: 200 }),
    });
    assert.deepEqual((await together.discoverModels('k-tog')).map((m) => m.modelId), ['Qwen/Qwen2.5-Coder-32B-Instruct']);

    const root = mkdtempSync(join(tmpdir(), 'matrix-ag5-'));
    const ws = join(root, 'ws'), gRoot = join(root, 'g');
    mkdirSync(ws, { recursive: true }); mkdirSync(gRoot, { recursive: true });
    const server = new ControlPlaneServer({ host: '127.0.0.1', port: 0, workspaceDir: ws, enableLiveHardware: false, globalDbPath: join(gRoot, 'global.db'), mcpGlobalPath: join(gRoot, 'mcp.json'), skillsGlobalDir: join(gRoot, 'skills'), agMemoryDataDir: join(gRoot, 'ag') });
    const baseUrl = (await server.start()).url;
    const ipc = async <T>(channel: string, payload?: unknown) => (await (await fetch(`${baseUrl}/api/ipc`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: baseUrl, Authorization: `Bearer ${server.getAuthToken()}` }, body: JSON.stringify({ channel, payload }) })).json()) as { ok: boolean; result: T };
    try {
      await ipc('vault:storeKey', { id: 'key-groq-e2e', provider: 'groq', label: 'Groq E2E', plaintextKey: 'matrix-demo-groq-1234', alertThresholdPct: 80, hardStopOnLimit: false });
      const dRes = await ipc<{ provider: string; models: Array<{ modelId: string }> }>('vault:discoverModels', { apiKeyId: 'key-groq-e2e' });
      assert.equal(dRes.result.provider, 'groq');
      assert.ok(dRes.result.models.some((m) => m.modelId === 'llama-3.3-70b-versatile'));
      assert.equal((await fetch(`${baseUrl}/components/vault/vault-model-selection.js`)).status, 200);
    } finally { await server.stop(); rmSync(root, { recursive: true, force: true }); }
  });

  it('3. Quick Chat Harness: mounts node-harness.view.js cleanly without ReferenceError (loadHarnessTarget)', async () => {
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
    const calls: string[] = [];
    const container = new MockDomNode('MAIN');
    await mountNodeHarnessView(container as never, {
      state: { harnessTarget: { mode: 'quick_chat', conversationId: 'imp-1' }, activeProvider: 'gemini', activeModelId: 'gemini-2.5-pro' },
      invokeIpc: async (ch: string) => {
        calls.push(ch);
        if (ch === 'quickChat:getTranscript') return { conversation: { id: 'imp-1', title: 'Quick Chat', provider: 'gemini', modelId: 'gemini-2.5-pro' }, transcript: [] };
        return { skills: [], rules: [], mcpServers: [], files: [], models: [] };
      },
      showToast: (msg: string) => { throw new Error(`Unexpected toast: ${msg}`); },
      switchView: async () => undefined,
    });
    assert.ok(calls.includes('quickChat:getTranscript'));
    assert.ok(container.children.some((c) => c.classList.contains('harness-shell')));
  });
});
