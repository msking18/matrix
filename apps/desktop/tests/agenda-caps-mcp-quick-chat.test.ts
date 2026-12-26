/**
 * @fileoverview Regression tests for post-provisioning spend cap editing + telemetry safety,
 * `renderMcpTab` fix, and permission-gated Quick Chat file/exec + Matrix temp folder lifecycle.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluateKeyQuota } from '../../../packages/metering/src/index.ts';
import { bootstrapWorkspaceControlPlane } from '../src/server/workspace/workspace-bootstrap.ts';
import { AgentTurnRunner } from '../src/server/turns/agent-turn-runner.ts';
import { executeAgentTool } from '../src/server/turns/tools/agent-tools-executor.ts';
import { ToolApprovalBroker } from '../src/server/turns/guards/tool-approval-broker.ts';
import { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';
import { renderCustomizationsTab } from '../src/ui/components/vault/customizations-tabs.js';
import type { TurnStreamEvent } from '../src/ipc/harness-contracts.ts';

function installMockDom() {
  const mkNode = (tag: string) => {
    const el: Record<string, any> = {
      tagName: tag.toUpperCase(), className: '', textContent: '', value: '', style: {}, children: [], attrs: {}, listeners: new Map(),
      append(...kids: any[]) { this.children.push(...kids); },
      replaceChildren(...kids: any[]) { this.children = [...kids]; },
      addEventListener(ev: string, fn: any) { this.listeners.set(ev, fn); },
      setAttribute(k: string, v: string) { this.attrs[k] = v; },
      querySelectorAll() { return []; },
    };
    return el;
  };
  const prev = (globalThis as any).document;
  (globalThis as any).document = { createElement: (t: string) => mkNode(t), createTextNode: (t: string) => ({ nodeType: 3, textContent: t }) };
  return () => { (globalThis as any).document = prev; };
}

describe('Agenda: Spend Caps, renderMcpTab, and Permission-Gated Quick Chat', () => {
  it('edits spend caps & tier post-provisioning while preserving historical telemetry safely', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'matrix-cap-ws-'));
    const gDir = mkdtempSync(join(tmpdir(), 'matrix-cap-glob-'));
    const cp = await bootstrapWorkspaceControlPlane({ workspaceDir: ws, globalDbPath: join(gDir, 'global.db'), masterPassphrase: 'cap-secret', enableLiveHardware: false });
    try {
      const stored = await cp.router.handle('vault:storeKey', { id: 'key-paid-1', provider: 'openai', label: 'OpenAI Paid', plaintextKey: 'sk-proj-test-123456', dailyBudgetUsd: 1.0, monthlyBudgetUsd: 10.0, hardStopOnLimit: true, isFreeTier: false });
      assert.equal(stored.dailyBudgetUsd, 1.0);
      const day = new Date().toISOString().slice(0, 10), month = day.slice(0, 7);
      cp.db.raw.prepare(`INSERT INTO usage_ledger (id, timestamp, date_day, date_month, project_id, conversation_node_id, api_key_id, provider, requested_model_id, model_id, was_model_swapped, role, input_tokens, output_tokens, cached_read_tokens, cached_write_tokens, reasoning_tokens, total_tokens, input_cost_usd, output_cost_usd, cost_usd, latency_ms, was_dead_end) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'coder', 1000, 500, 0, 0, 0, 1500, 0.8, 0.7, 1.5, 100, 0)`).run('u-1', `${day}T10:00:00Z`, day, month, cp.projectId, 'n1', 'key-paid-1', 'openai', 'gpt-4.1', 'gpt-4.1');

      let fin = await cp.router.handle('dashboard:getFinOpsSummary', { dateDay: day, dateMonth: month });
      assert.equal(fin.keyCards[0].quota.hardLimitReached, true);

      await cp.router.handle('vault:updateKey', { id: 'key-paid-1', status: 'QUOTA_EXHAUSTED' });
      const raised = await cp.router.handle('vault:updateKey', { id: 'key-paid-1', label: 'OpenAI Raised', dailyBudgetUsd: 5.0, monthlyBudgetUsd: null, alertThresholdPct: 0.9 });
      assert.equal(raised.status, 'ACTIVE');
      fin = await cp.router.handle('dashboard:getFinOpsSummary', { dateDay: day, dateMonth: month });
      assert.equal(fin.keyCards[0].key.label, 'OpenAI Raised');
      assert.equal(fin.keyCards[0].key.dailyBudgetUsd, 5.0);
      assert.equal(fin.keyCards[0].key.monthlyBudgetUsd, null);
      assert.equal(fin.keyCards[0].quota.hardLimitReached, false);

      await cp.router.handle('vault:updateKey', { id: 'key-paid-1', dailyBudgetUsd: 0.5, isFreeTier: true });
      fin = await cp.router.handle('dashboard:getFinOpsSummary', { dateDay: day, dateMonth: month });
      assert.equal(fin.keyCards[0].key.isFreeTier, true);
      assert.equal(fin.keyCards[0].dailySpendUsd, 1.5);
      assert.equal(fin.keyCards[0].quota.hardLimitReached, false);
      assert.equal(evaluateKeyQuota(cp.keysRepo.getKeyById('key-paid-1')!, { dailySpendUsd: 1.5, monthlySpendUsd: 1.5, dailyTokens: 1500, monthlyTokens: 1500, rolling7DayDailyAvgUsd: 1.5 }).projectedRunwayDays, null);
    } finally {
      cp.close(); rmSync(ws, { recursive: true, force: true }); rmSync(gDir, { recursive: true, force: true });
    }
  });

  it('renders MCP tab in customizations-tabs.js without ReferenceError', async () => {
    const restore = installMockDom();
    try {
      const host = { replaceChildren(node: any) { this.rendered = node; }, rendered: null as any };
      await renderCustomizationsTab(host, 'mcp', {
        state: { workspaceDir: '/ws' },
        invokeIpc: async (ch: string) => ch === 'customizations:getCatalog' ? {
          mcpServers: [{ serverId: 'github-mcp-server', scope: 'global', transport: 'stdio', mode: 'lazy', enabled: true, pinnedTools: [{ name: 'search_code', mode: 'lazy', pinnedHash: 'abc123' }] }],
          skills: [], rules: [],
        } : {},
        showToast: () => {},
      });
      assert.ok(host.rendered);
      assert.match(JSON.stringify(host.rendered), /MCP Server Registry/);
      assert.match(JSON.stringify(host.rendered), /github-mcp-server/);
    } finally { restore(); }
  });

  it('gates Quick Chat file creation & shell exec with approval, uses Matrix temp folder, and cleans up only on delete', async () => {
    const gDir = mkdtempSync(join(tmpdir(), 'matrix-imp-glob-'));
    const customDir = mkdtempSync(join(tmpdir(), 'matrix-imp-custom-'));
    const prevTemp = process.env.MATRIX_QUICK_CHAT_TEMP_DIR;
    process.env.MATRIX_QUICK_CHAT_TEMP_DIR = join(gDir, 'temp', 'quick_chat');
    const reg = new GlobalRegistryService({ globalDbPath: join(gDir, 'global.db') });
    const broker = new ToolApprovalBroker();
    let step = 0;
    try {
      await assert.rejects(() => executeAgentTool({ mode: 'quick_chat' }, { id: 'x1', name: 'write_file', arguments: { filePath: 'a.txt', content: 'hi' } }), /Tool denied in Quick Chat mode/);
      reg.vault.keysRepo.upsertKey({ id: 'k-imp', provider: 'openai', label: 'Imp', encryptedKey: reg.vault.enclave.encryptSecret('sk-live-imp-1234'), keyHint: '...1234', alertThresholdPct: 0.8, hardStopOnLimit: true, status: 'ACTIVE', createdAt: new Date().toISOString() });

      const runner = new AgentTurnRunner({
        globalRegistry: reg, approvalBroker: broker, getActiveWorkspace: () => null,
        fetchFn: async () => {
          step += 1;
          const sse = (obj: Record<string, unknown>) => new Response(`data: ${JSON.stringify(obj)}\n\ndata: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
          if (step === 1) return sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'tc1', function: { name: 'write_file', arguments: JSON.stringify({ filePath: 'hello.js', content: 'console.log("hi-matrix");\n' }) } }] } }] });
          if (step === 2) return sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'tc2', function: { name: 'run_shell', arguments: JSON.stringify({ command: 'node hello.js' }) } }] } }] });
          if (step === 3) return sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'tc3', function: { name: 'run_shell', arguments: JSON.stringify({ command: 'node -e "console.log(2+2)"' }) } }] } }] });
          return sse({ choices: [{ delta: { content: 'Done!' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
        },
      });

      const conv = reg.quickChats.create({ title: 'Temp Exec Chat', provider: 'openai', modelId: 'gpt-4.1' });
      const started = await runner.startTurn({ mode: 'quick_chat', conversationId: conv.id, prompt: 'Create hello.js and run it', confidencePct: 99 });
      const events: TurnStreamEvent[] = [];
      let approvalsSeen = 0;
      await new Promise<void>((resolveDone) => {
        runner.subscribe(started.runId!, (e) => {
          events.push(e);
          if (e.eventType === 'status' && e.payload.state === 'TOOL_APPROVAL_REQUIRED') {
            approvalsSeen += 1;
            const alwaysAllow = approvalsSeen === 2;
            broker.resolveApproval(String(e.payload.approvalId), { approved: true, alwaysAllow });
          }
          if (e.eventType === 'turn_completed' || e.eventType === 'turn_error' || e.eventType === 'turn_aborted') resolveDone();
        });
      });

      assert.equal(approvalsSeen, 2);
      const tempDir = reg.quickChats.getDefaultTempDir(conv.id);
      assert.equal(readFileSync(join(tempDir, 'hello.js'), 'utf8'), 'console.log("hi-matrix");\n');
      assert.ok(events.some((e) => e.eventType === 'tool_result' && e.toolName === 'run_shell' && String(e.payload.output).includes('hi-matrix')));
      assert.ok(events.some((e) => e.eventType === 'tool_result' && e.toolName === 'run_shell' && String(e.payload.output).includes('4')));

      reg.quickChats.setArchived(conv.id, true);
      assert.equal(existsSync(tempDir), true);
      reg.quickChats.delete(conv.id);
      assert.equal(existsSync(tempDir), false);

      const conv2 = reg.quickChats.create({ title: 'Custom Folder Chat', provider: 'openai', modelId: 'gpt-4.1' });
      const auth = await executeAgentTool({
        mode: 'quick_chat',
        authorizeTool: async () => ({ allowed: true, workingDir: customDir }),
      }, { id: 'cf1', name: 'write_file', arguments: { filePath: 'note.txt', content: 'keep-me' } });
      assert.match(auth.output, /Created note\.txt/);
      reg.quickChats.setWorkspacePolicy(conv2.id, { workingDir: customDir });
      reg.quickChats.delete(conv2.id);
      assert.equal(existsSync(join(customDir, 'note.txt')), true);
    } finally {
      if (prevTemp === undefined) delete process.env.MATRIX_QUICK_CHAT_TEMP_DIR; else process.env.MATRIX_QUICK_CHAT_TEMP_DIR = prevTemp;
      reg.close(); rmSync(gDir, { recursive: true, force: true }); rmSync(customDir, { recursive: true, force: true });
    }
  });
});
