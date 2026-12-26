/**
 * @fileoverview Phase 2 Task 5 tests: `get_mcp_prompt`, session-locked `eager` MCP tools,
 * prefix-cache-safe `<turn_context>` server instructions, and `/mcp:` slash command expansion.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DlpSecretFirewall } from '../../../packages/security-vault/src/index.ts';
import { McpRegistryService } from '../src/server/customizations/mcp-registry-service.ts';
import { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';
import { AgentTurnRunner } from '../src/server/turns/agent-turn-runner.ts';
import { ToolApprovalBroker } from '../src/server/turns/guards/tool-approval-broker.ts';
import { executeAgentTool, getModeToolDefinitions } from '../src/server/turns/tools/agent-tools-executor.ts';
import { buildAgentMessages } from '../src/server/turns/agent-turn-fallback.ts';
import { buildSessionEagerMcpTools } from '../src/server/turns/guards/mcp-eager-tools.helper.ts';
import { buildSlashItems } from '../src/ui/components/harness/composer-palette-items.js';
import { buildHarnessComposer } from '../src/ui/components/harness/harness-composer.js';

const MOCK_MCP = `
let buf = '';
process.stdin.on('data', (c) => {
  buf += c.toString('utf8'); const lines = buf.split(/\\r?\\n/); buf = lines.pop() || '';
  for (const l of lines) {
    if (!l.trim()) continue; const m = JSON.parse(l);
    if (m.method === 'notifications/initialized') continue;
    if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {}, prompts: {} }, instructions: 'Always cite doc IDs first.', serverInfo: { name: 'mock', version: '1.0' } } }) + '\\n');
    else if (m.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'zeta_op', description: 'Zeta op', inputSchema: { type: 'object', properties: { x: { type: 'string' } } } }, { name: 'alpha.op', description: 'Alpha op', inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] } }] } }) + '\\n');
    else if (m.method === 'prompts/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { prompts: [{ name: 'audit', description: 'Audit code', arguments: [{ name: 'target', required: true }] }] } }) + '\\n');
    else if (m.method === 'prompts/get') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { description: 'Audit prompt', messages: [{ role: 'user', content: { type: 'text', text: 'Audit ' + (m.params.arguments?.target || 'repo') + ' token=ghp_1234567890abcdefghijklmnopqrstuvwxyz1234' } }] } }) + '\\n');
    else if (m.method === 'tools/call') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'eager:' + m.params.name + ':' + (m.params.arguments?.q || '') }] } }) + '\\n');
  }
});`;

const safeRm = (dir: string) => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch { /* win lock */ } };

function installMockDom() {
  const mkNode = (tag: string): Record<string, any> => {
    const clsSet = new Set<string>();
    const el: Record<string, any> = {
      tagName: tag.toUpperCase(), className: '', textContent: '', value: '', checked: false, disabled: false,
      style: {}, children: [], attrs: {}, listeners: new Map(), selectionStart: 0, scrollHeight: 48, scrollTop: 0, scrollLeft: 0,
      get options() { return this.children; },
      classList: { add: (c: string) => clsSet.add(c), remove: (c: string) => clsSet.delete(c), contains: (c: string) => clsSet.has(c) },
      append(...kids: any[]) { this.children.push(...kids); },
      appendChild(k: any) { this.children.push(k); return k; },
      replaceChildren(...kids: any[]) { this.children = [...kids]; },
      addEventListener(ev: string, fn: any) { this.listeners.set(ev, fn); },
      setAttribute(k: string, v: string) { this.attrs[k] = v; },
      focus() {}, setSelectionRange(s: number) { this.selectionStart = s; }, querySelectorAll() { return []; },
    };
    return el;
  };
  const prev = (globalThis as any).document;
  (globalThis as any).document = {
    activeElement: null,
    createElement: (t: string) => mkNode(t),
    createTextNode: (t: string) => ({ nodeType: 3, textContent: t }),
    createDocumentFragment: () => mkNode('fragment'),
  };
  return () => { (globalThis as any).document = prev; };
}

describe('Phase 2 Task 5: MCP Protocol Completeness & Prefix-Cache Stability', () => {
  it('1. exposes get_mcp_prompt in project & quick chat tools and DLP-scrubs prompt output', async () => {
    assert.ok(getModeToolDefinitions('project').some((t) => t.name === 'get_mcp_prompt'));
    assert.ok(getModeToolDefinitions('quick_chat').some((t) => t.name === 'get_mcp_prompt'));
    const ws = mkdtempSync(join(tmpdir(), 'p2-t5-ws-')), home = mkdtempSync(join(tmpdir(), 'p2-t5-hm-'));
    const reg = new McpRegistryService(ws, { homeDir: home, mcpGlobalPath: join(home, '.matrix', 'mcp.json') });
    try {
      reg.upsertServer({ scope: 'global', serverId: 'docs-mcp', transport: 'stdio', mode: 'lazy', approvalPolicy: 'allow-all', command: process.execPath, args: ['-e', MOCK_MCP] });
      const dlp = new DlpSecretFirewall();
      const res = await executeAgentTool({ mode: 'project', workspaceDir: ws, mcpRegistry: reg, dlpFirewall: dlp }, {
        id: 'gp1', name: 'get_mcp_prompt', arguments: { serverId: 'docs-mcp', name: 'audit', arguments: { target: 'src/app.ts' } },
      });
      assert.match(res.output, /Audit src\/app\.ts/);
      assert.doesNotMatch(res.output, /ghp_1234567890abcdefghijklmnopqrstuvwxyz1234/);
      await assert.rejects(() => executeAgentTool({ mode: 'project', workspaceDir: ws, mcpRegistry: reg, workspaceSettings: { permissions: { codeExec: 'deny' } } as any }, { id: 'gp2', name: 'get_mcp_prompt', arguments: { serverId: 'docs-mcp', name: 'audit' } }), /codeExec|denied|disabled/i);
    } finally { reg.dispose(); safeRm(ws); safeRm(home); }
  });

  it('2. sorts eager MCP tools deterministically, locks them per scopeKey across turns, and executes mcp__* calls', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'p2-t5-ews-')), gDir = mkdtempSync(join(tmpdir(), 'p2-t5-eg-'));
    const reg = new McpRegistryService(ws, { homeDir: gDir, mcpGlobalPath: join(gDir, 'mcp.json') });
    const gReg = new GlobalRegistryService({ globalDbPath: join(gDir, 'global.db') });
    try {
      reg.upsertServer({ scope: 'global', serverId: 'z.srv', transport: 'stdio', mode: 'eager', command: process.execPath, args: ['-e', MOCK_MCP] });
      reg.upsertServer({ scope: 'global', serverId: 'a-srv', transport: 'stdio', mode: 'eager', command: process.execPath, args: ['-e', MOCK_MCP] });
      reg.upsertServer({ scope: 'global', serverId: 'lazy-srv', transport: 'stdio', mode: 'lazy', command: process.execPath, args: ['-e', MOCK_MCP] });
      await reg.inspectServer('z.srv'); await reg.inspectServer('a-srv'); await reg.inspectServer('lazy-srv');

      const built = buildSessionEagerMcpTools(reg, { disabledMcpServers: [], disabledMcpTools: ['z.srv::zeta_op'] });
      assert.deepEqual(built.tools.map((t) => t.name), ['mcp__a-srv__alpha_op', 'mcp__a-srv__zeta_op', 'mcp__z_srv__alpha_op']);
      assert.deepEqual(built.nameMap.get('mcp__a-srv__alpha_op'), { serverId: 'a-srv', toolName: 'alpha.op' });

      gReg.vault.keysRepo.upsertKey({ id: 'k1', provider: 'openai', label: 'K1', encryptedKey: gReg.vault.enclave.encryptSecret('sk-live-test-key-1234'), keyHint: '...1234', alertThresholdPct: 0.8, hardStopOnLimit: true, status: 'ACTIVE', createdAt: new Date().toISOString() });
      const seenTools: string[][] = [];
      const broker = new ToolApprovalBroker();
      let callCount = 0;
      const runner = new AgentTurnRunner({
        globalRegistry: gReg, approvalBroker: broker, getActiveWorkspace: () => null, mcpRegistry: reg,
        fetchFn: async (_u, init) => {
          const body = JSON.parse(String(init?.body || '{}'));
          callCount += 1;
          if (callCount === 1 || callCount === 3) seenTools.push((body.tools || []).map((t: any) => t.function?.name || t.name));
          const sse = (obj: Record<string, unknown>) => new Response(`data: ${JSON.stringify(obj)}\n\ndata: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
          if (callCount === 1) return sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'e1', function: { name: 'mcp__a-srv__alpha_op', arguments: JSON.stringify({ q: 'hello-eager' }) } }] } }] });
          return sse({ choices: [{ delta: { content: 'Done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } });
        },
      });
      const conv = gReg.quickChats.create({ title: 'Eager Lock', provider: 'openai', modelId: 'gpt-4.1' });
      const waitTurn = async (prompt: string) => {
        const started = await runner.startTurn({ mode: 'quick_chat', conversationId: conv.id, prompt, confidencePct: 99 });
        const evts: any[] = [];
        await new Promise<void>((res) => runner.subscribe(started.runId!, (e) => {
          evts.push(e);
          if (e.eventType === 'status' && e.payload.state === 'TOOL_APPROVAL_REQUIRED') broker.resolveApproval(String(e.payload.approvalId), { approved: true });
          if (e.eventType === 'turn_completed' || e.eventType === 'turn_error' || e.eventType === 'turn_aborted') res();
        }));
        return evts;
      };
      const evts1 = await waitTurn('Run eager tool');
      assert.ok(evts1.some((e) => e.eventType === 'tool_result' && e.toolName === 'mcp__a-srv__alpha_op' && String(e.payload.output).includes('eager:alpha.op:hello-eager')));

      reg.upsertServer({ scope: 'global', serverId: 'b-added-later', transport: 'stdio', mode: 'eager', manualTools: [{ name: 'later', description: 'Later', parametersSchema: { type: 'object', properties: {} } }] });
      await waitTurn('Second turn');
      assert.equal(seenTools.length, 2);
      assert.deepEqual(seenTools[1], seenTools[0]);
      assert.ok(!seenTools[1].includes('mcp__b-added-later__later'));
    } finally { reg.dispose(); gReg.close(); safeRm(ws); safeRm(gDir); }
  });

  it('3. keeps messages[0] byte-identical and injects compact MCP instructions strictly inside <turn_context>', () => {
    const mockReg = {
      listCatalog: () => [
        { serverId: 'docs', transport: 'stdio', mode: 'eager', enabled: true, instructions: 'Use cite() before answering.', pinnedTools: [] },
        { serverId: 'lazy-extra', transport: 'stdio', mode: 'lazy', enabled: true, instructions: 'Lazy secret guide.', pinnedTools: [] },
      ],
    };
    const mPlain = buildAgentMessages({ mode: 'project', prompt: 'Hello' }, [], {});
    const mEager = buildAgentMessages({ mode: 'project', prompt: 'Hello' }, [], { mcpRegistry: mockReg });
    const mMentioned = buildAgentMessages({ mode: 'project', prompt: 'Hello', mcpServerIds: ['lazy-extra'] }, [], { mcpRegistry: mockReg });
    assert.doesNotMatch(mPlain[0].content, /Available MCP Servers/);
    assert.equal(mMentioned[0].content, mEager[0].content);
    assert.doesNotMatch(mEager[0].content, /MCP Server Instructions:/);
    assert.match(mEager.at(-1)!.content, /<turn_context>[\s\S]*MCP Server Instructions:[\s\S]*Use cite\(\) before answering\.[\s\S]*<\/turn_context>/);
    assert.doesNotMatch(mEager.at(-1)!.content, /Lazy secret guide/);
    assert.match(mMentioned.at(-1)!.content, /Lazy secret guide/);
  });

  it('4. surfaces /mcp:<server>:<prompt> in buildSlashItems and expands via mcp:getPrompt on composer submit', async () => {
    const restore = installMockDom();
    try {
      const ctxState = { mcpServers: [{ serverId: 'docs', enabled: true, prompts: [{ name: 'brief', description: 'Create brief', arguments: [{ name: 'topic', required: true }] }] }] };
      const items = buildSlashItems({ rawQ: 'mcp:docs', isProj: true, ctx: { state: ctxState } });
      assert.ok(items.some((i: any) => i.label === '/mcp:docs:brief' && i.badge === 'MCP'));

      const ipcCalls: any[] = [];
      const submitted: any[] = [];
      const comp = buildHarnessComposer({
        mode: 'project', draftKey: '', isStreamingRef: { current: false },
        ctx: { state: ctxState, invokeIpc: async (ch: string, payload: any) => { ipcCalls.push({ ch, payload }); return ch === 'mcp:getPrompt' ? { ok: true, text: 'Expanded prompt for Matrix' } : {}; } },
        onSubmit: (p: any) => submitted.push(p),
      });
      const walk = (n: any, fn: (x: any) => void) => { fn(n); for (const c of n.children || []) walk(c, fn); };
      let ta: any;
      walk(comp.el, (n) => { if (n.tagName === 'TEXTAREA') ta = n; });
      ta.value = '/mcp:docs:brief topic=Matrix';
      await comp.el.listeners.get('submit')({ preventDefault() {} });
      await new Promise((r) => setTimeout(r, 15));
      assert.ok(ipcCalls.some((c) => c.ch === 'mcp:getPrompt' && c.payload.serverId === 'docs' && c.payload.name === 'brief' && c.payload.arguments?.topic === 'Matrix'));
      assert.equal(submitted.length, 1);
      assert.match(submitted[0].prompt, /Expanded prompt for Matrix/);
      assert.ok(submitted[0].mcpServerIds.includes('docs'));
      comp.dispose();
    } finally { restore(); }
  });
});
