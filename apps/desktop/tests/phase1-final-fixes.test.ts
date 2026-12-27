/**
 * @fileoverview Focused TDD tests for Phase 1 Final Branch Review fixes (#2, #3, #5, #6, #7).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LLMProviderAdapter } from '../../../packages/shared-types/src/index.ts';
import { ensureProjectMemoryInitialized, listAllProjectMemories } from '../../../packages/memory-bridge/src/index.ts';
import { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';
import { WorkspaceRuntime } from '../src/server/workspace/workspace-runtime.ts';
import { DaemonEventBus } from '../src/server/daemon/daemon-event-bus.ts';
import { ToolApprovalBroker } from '../src/server/turns/guards/tool-approval-broker.ts';
import { FileLeaseGuard } from '../src/server/turns/guards/file-lease-guard.ts';
import { AgentTurnRunner, type ActiveWorkspaceRunnerView } from '../src/server/turns/agent-turn-runner.ts';
import { createWorkspaceSettingsHandlers } from '../src/server/ipc/workspace-settings-handlers.ts';
import { createProjectFolderAuthorizer } from '../src/server/turns/guards/folder-permission.helper.ts';
import { createToolAuthorizer, enqueueSubAgentContinuations, NodeContinuationQueue } from '../src/server/turns/turn-runner-helpers.ts';
import { createQuickChatToolAuthorizer } from '../src/server/turns/guards/quick-chat-workspace.helper.ts';
import { createProjectTurnStore } from '../src/server/turns/turn-store.ts';
import { buildAttachmentPreviewUrl } from '../src/ui/components/harness/harness-composer-chips.js';
import { mountProvenanceBlameView } from '../src/ui/views/provenance-blame.view.js';
import { createApprovalCard } from '../src/ui/components/harness/harness-approval-card.js';

function toWsView(rt: WorkspaceRuntime, workspaceId: string): ActiveWorkspaceRunnerView {
  return {
    workspaceId, workspaceDir: rt.workspaceDir, projectId: rt.projectId, dagRepo: rt.dagRepo,
    turnsRepo: rt.turnsRepo, usageRepo: rt.usageRepo, provRepo: rt.provRepo, keysRepo: rt.keysRepo,
    enclave: rt.enclave, dlpFirewall: rt.dlpFirewall, turnService: rt.turnService,
    scanner: rt.scanner, skillsManager: rt.skillsManager, mcpRegistry: rt.mcpRegistry,
    subagentManager: rt.subagentManager,
    getWorkspaceSettings: () => rt.workspaceSettingsStore.getSettings(),
    getSettings: () => ({ ...rt.workspaceService.getSettings(), confidenceGateEnabled: false }),
  };
}

function withMockDom(fn: (mkNode: (t: string) => any) => Promise<void> | void) {
  const mkNode = (tag: string): any => {
    const ls = new Map<string, Set<Function>>();
    const el: any = {
      tagName: tag.toUpperCase(), style: {}, dataset: {}, children: [], value: '', disabled: false, className: '',
      addEventListener(t: string, cb: Function) { if (!ls.has(t)) ls.set(t, new Set()); ls.get(t)!.add(cb); },
      click() { for (const cb of ls.get('click') ?? []) cb({ type: 'click', target: el, preventDefault() {}, stopPropagation() {} }); },
      append(...ns: any[]) { for (const n of ns) if (n != null) el.children.push(typeof n === 'string' ? { textContent: n } : n); },
      replaceChildren(...ns: any[]) { el.children = []; el.append(...ns); },
      querySelectorAll(sel: string) {
        const out: any[] = [];
        const walk = (n: any) => { if (sel === 'button' && n.tagName === 'BUTTON') out.push(n); for (const c of n.children || []) walk(c); };
        walk(el); return out;
      },
      get textContent(): string { return (el._t ?? '') + el.children.map((c: any) => c.textContent || '').join(''); },
      set textContent(v: string) { el._t = String(v ?? ''); el.children = []; },
    };
    return el;
  };
  const prevDoc = globalThis.document;
  (globalThis as any).document = { createElement: (t: string) => mkNode(t), createTextNode: (t: string) => ({ textContent: t }) };
  return Promise.resolve(fn(mkNode)).finally(() => { globalThis.document = prevDoc; });
}

test('Fix #2: AgentTurnRunner routes fs/shell to isolatedWorkspacePath and memory tools to parent workspace', async () => {
  const root = mkdtempSync(join(tmpdir(), 'matrix-fix2-'));
  const parentDir = join(root, 'parent'), wtDir = join(root, 'wt'), agDir = join(root, 'ag');
  mkdirSync(parentDir); mkdirSync(wtDir); mkdirSync(agDir);
  ensureProjectMemoryInitialized(parentDir, { projectName: 'Parent', dataRoot: agDir });
  const reg = new GlobalRegistryService({ globalDbPath: join(root, 'global.db') });
  const rt = new WorkspaceRuntime({ workspaceDir: parentDir, agMemoryDataDir: agDir, seedDemo: false, globalVault: reg.vault, getGlobalSettings: () => reg.settings.getGlobalSettings() });
  rt.workspaceSettingsStore.updateSettings({ preset: 'autonomous' });
  try {
    const node = rt.projectGraph.createConversationNode(rt.dagRepo, rt.projectId, { title: 'WT', phase: 'BUILD', provider: 'ollama', modelId: 'qwen2.5:7b', nodeType: 'ROOT', role: 'coder' }, rt.turnsRepo).node;
    rt.db.raw.prepare('UPDATE conversation_nodes SET isolated_workspace_path = ?, vcs_branch_or_change_id = ? WHERE id = ?').run(wtDir, 'chat-wt', node.id);
    const runner = new AgentTurnRunner({ globalRegistry: reg, getActiveWorkspace: () => toWsView(rt, 'ws-1') });
    let step = 0;
    const adapter: LLMProviderAdapter = {
      id: 'ollama',
      async *chatStream() {
        step++;
        if (step === 1) yield { type: 'tool_call', toolCall: { id: 'c1', name: 'write_file', arguments: { filePath: 'wt-only.txt', content: 'from-wt' } } };
        else if (step === 2) yield { type: 'tool_call', toolCall: { id: 'c2', name: 'run_shell', arguments: { command: 'node -e "process.stdout.write(process.cwd())"' } } };
        else if (step === 3) yield { type: 'tool_call', toolCall: { id: 'c3', name: 'save_project_memory', arguments: { title: 'WT Note', summary: 'Saved to parent', slug: 'wt-note', files: ['wt-only.txt'] } } };
        else yield { type: 'text', text: 'done' };
      },
    } as LLMProviderAdapter;
    (runner as unknown as { resolveAdapter: () => Promise<{ adapter: LLMProviderAdapter; apiKeyId: null }> }).resolveAdapter = async () => ({ adapter, apiKeyId: null });
    const started = await runner.startTurn({ mode: 'project', workspaceId: 'ws-1', nodeId: node.id, prompt: 'run in wt', confidencePct: 100 });
    const shellOutputs: string[] = [], memOutputs: string[] = [];
    await new Promise<void>((resolve) => {
      runner.subscribe(started.runId!, (e) => {
        if (e.eventType === 'tool_result' && e.toolName === 'run_shell') shellOutputs.push(String(e.payload.output ?? ''));
        if (e.eventType === 'tool_result' && e.toolName === 'save_project_memory') memOutputs.push(String(e.payload.output ?? ''));
        if (e.eventType === 'turn_completed' || e.eventType === 'turn_error') resolve();
      });
    });
    assert.equal(readFileSync(join(wtDir, 'wt-only.txt'), 'utf8'), 'from-wt');
    const shellCwd = JSON.parse(shellOutputs[0] ?? '{}').output;
    assert.ok(shellCwd === wtDir || shellCwd === '/workspace');
    assert.equal(JSON.parse(memOutputs[0] ?? '{}').ok, true);
    const mem = listAllProjectMemories(parentDir, { dataRoot: agDir });
    assert.equal(mem.nodes.some((n) => n.slug === 'wt-note'), true);
  } finally { rt.close(); reg.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test('Fix #3: FileLeaseGuard emits SSE TOOL_APPROVAL_REQUIRED, IPC forwards action, and approval card renders 3 buttons', async () => {
  const root = mkdtempSync(join(tmpdir(), 'matrix-fix3-'));
  const dir = join(root, 'ws'); mkdirSync(dir); writeFileSync(join(dir, 'shared.ts'), 'export const a = 1;\n', 'utf8');
  const reg = new GlobalRegistryService({ globalDbPath: join(root, 'global.db') });
  const rt = new WorkspaceRuntime({ workspaceDir: dir, seedDemo: false, globalVault: reg.vault, getGlobalSettings: () => reg.settings.getGlobalSettings() });
  rt.workspaceSettingsStore.updateSettings({ preset: 'autonomous' });
  const bus = new DaemonEventBus(), broker = new ToolApprovalBroker(bus), guard = new FileLeaseGuard(broker, bus);
  try {
    const n1 = rt.projectGraph.createConversationNode(rt.dagRepo, rt.projectId, { title: 'N1', phase: 'BUILD', provider: 'ollama', modelId: 'qwen2.5:7b', nodeType: 'ROOT', role: 'coder' }, rt.turnsRepo).node;
    await guard.claimForEdit({ workspaceId: 'ws1', workspaceDir: dir, filePath: 'shared.ts', runId: 'other-run', nodeId: 'other-node' });
    const runner = new AgentTurnRunner({ globalRegistry: reg, approvalBroker: broker, eventBus: bus, fileLeaseGuard: guard, getActiveWorkspace: () => toWsView(rt, 'ws1') });
    let step = 0;
    const adapter: LLMProviderAdapter = {
      id: 'ollama',
      async *chatStream() { step++; if (step === 1) yield { type: 'tool_call', toolCall: { id: 'c1', name: 'edit_file', arguments: { filePath: 'shared.ts', oldText: 'a = 1', newText: 'a = 2' } } }; else yield { type: 'text', text: 'ok' }; },
    } as LLMProviderAdapter;
    (runner as unknown as { resolveAdapter: () => Promise<{ adapter: LLMProviderAdapter; apiKeyId: null }> }).resolveAdapter = async () => ({ adapter, apiKeyId: null });
    const started = await runner.startTurn({ mode: 'project', workspaceId: 'ws1', nodeId: n1.id, prompt: 'edit', confidencePct: 100 });
    const statuses: Array<Record<string, unknown>> = [];
    const doneP = new Promise<void>((resolve) => {
      runner.subscribe(started.runId!, (e) => { if (e.eventType === 'status') statuses.push(e.payload); if (e.eventType === 'turn_completed' || e.eventType === 'turn_error') resolve(); });
    });
    const deadline = Date.now() + 3000;
    while (broker.listPending('ws1').length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 15));
    const pending = broker.listPending('ws1')[0];
    assert.ok(statuses.some((s) => s.state === 'TOOL_APPROVAL_REQUIRED' && s.conflictKind === 'file_lease' && s.approvalId === pending.approvalId));
    const handlers = createWorkspaceSettingsHandlers({ getRuntime: () => rt, approvalBroker: broker });
    const ipcRes = await handlers['orchestrator:resolveToolApproval']({ approvalId: pending.approvalId, approved: true, action: 'fork_worktree' });
    assert.equal(ipcRes.resolved, true);
    await doneP;
  } finally { rt.close(); reg.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }

  await withMockDom(() => {
    const resolved: any[] = [];
    const card = createApprovalCard({ payload: { approvalId: 'ap-fl', capability: 'fileWrite', toolName: 'file_lease_guard', targetPreview: 'a.ts', conflictKind: 'file_lease' }, onResolve: (d: any) => { resolved.push(d); } });
    const btns = card.el.querySelectorAll('button');
    assert.deepEqual(btns.map((b: any) => b.textContent), ['Wait for Turn', 'Proceed Anyway', 'Fork to Worktree']);
    btns[0].click();
    assert.equal(resolved[0].action, 'wait');
  });
});

test('Fix #5: Provenance view uses authedFetch + workspaceId and attachments include workspaceId', async () => {
  assert.equal(buildAttachmentPreviewUrl({ kind: 'image', storageScope: 'project', storageId: 'n1', storedFile: 'img.png' }, 'ws-99'), '/api/attachments?scope=project&id=n1&file=img.png&workspaceId=ws-99');
  const seenUrls: string[] = [];
  await withMockDom(async (mkNode) => {
    await mountProvenanceBlameView(mkNode('div'), {
      state: { workspaceId: 'ws-77', workspaceDir: '/tmp/ws' },
      authedFetch: async (url: string) => { seenUrls.push(url); return { ok: true, status: 200, json: async () => (url.includes('treemap') ? { directories: [], modelShares: [] } : { filePath: 'a.ts', totalLines: 1, lines: ['x'], decorations: [], popovers: {} }) }; },
    });
  });
  assert.equal(seenUrls.some((u) => u.startsWith('/api/provenance/treemap?workspaceId=ws-77')), true);
  assert.equal(seenUrls.some((u) => u.startsWith('/api/provenance/blame?workspaceId=ws-77')), true);
});

test('Fix #6 & #7: Tool approvals pass workspaceId + interactive:true; continuations & abortAll are pool-aware', async () => {
  const broker = new ToolApprovalBroker();
  const reqs: any[] = [];
  const origReq = broker.requestApproval.bind(broker);
  broker.requestApproval = ((p: any) => { reqs.push(p); return origReq(p); }) as any;
  const ac = new AbortController();
  const p1 = createProjectFolderAuthorizer({ runId: 'r1', nodeId: 'n1', workspaceId: 'ws-p', workspaceRoot: process.cwd(), workspaceSettings: { permissions: { fileWrite: 'ask' } }, approvalBroker: broker, signal: ac.signal, emitStatus: () => {} })('fileWrite', { id: '1', name: 'write_file', arguments: { filePath: 'a.txt' } });
  const p2 = createToolAuthorizer({ runId: 'r2', nodeId: 'n2', workspaceId: 'ws-t', workspaceSettings: { permissions: { codeExec: 'ask' } }, approvalBroker: broker, signal: ac.signal, emitStatus: () => {} })('codeExec', { id: '2', name: 'call_mcp_tool', arguments: {} });
  const p3 = createQuickChatToolAuthorizer({ runId: 'r3', conversationId: 'c1', workspaceId: 'ws-i', quickChatStore: { get: () => null, getDefaultTempDir: () => tmpdir(), setWorkspacePolicy: () => {} } as any, approvalBroker: broker, signal: ac.signal, emitStatus: () => {} })('fileRead', { id: '3', name: 'read_file', arguments: { filePath: 'x.txt' } });
  assert.deepEqual(reqs.map((r) => [r.workspaceId, r.interactive]), [['ws-p', true], ['ws-t', true], ['ws-i', true]]);
  broker.rejectAll(); await Promise.allSettled([p1, p2, p3]);

  const queue = new NodeContinuationQueue();
  const lookedUpIds: Array<string | undefined> = [], startedWsIds: Array<string | undefined> = [];
  enqueueSubAgentContinuations({
    evt: { isBackground: true, parentTarget: { mode: 'project', workspaceId: 'ws-a', projectId: 'proj-a', nodeId: 'node-a', provider: 'gemini', modelId: 'gemini-2.5-pro' }, receipt: { subagentId: 's1', parentNodeId: 'node-a', batchId: 'b1', role: 'coder', task: 't', status: 'COMPLETED', ok: true, editedFiles: [], stepsExecuted: 1, summaryExcerpt: 'ok', issuesDetected: [], completedAt: new Date().toISOString() }, batchStatus: { batchId: 'b1', totalInBatch: 1, completedCount: 1, failedCount: 0, batchComplete: true, receipts: [] } },
    queue,
    getWs: (wsId?: string) => { lookedUpIds.push(wsId); return wsId === 'ws-a' ? { workspaceId: 'ws-a', projectId: 'proj-a', turnsRepo: { createTurn: (x: any) => ({ id: 't1', turnIndex: 1, ...x, skills: [], mcpTools: [], attachments: [], costUsd: 0, totalTokens: 0, createdAt: '' }), listNodeTranscript: () => [] } as any } : null; },
    createStore: createProjectTurnStore,
    startTurn: async (i) => { startedWsIds.push(i.workspaceId); return { status: 'STARTED', runId: 'run-c', turnId: 'turn-c' }; },
    awaitRun: async () => undefined,
    emitNodeEvent: () => undefined,
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(lookedUpIds.includes('ws-a'), true);
  assert.deepEqual(startedWsIds, ['ws-a']);

  let abortedA = false, abortedB = false;
  const reg = new GlobalRegistryService({ globalDbPath: ':memory:' });
  const runner = new AgentTurnRunner({
    globalRegistry: reg,
    getActiveWorkspace: () => ({ workspaceId: 'ws-a', subagentManager: { abortAll: () => { abortedA = true; } } } as any),
    getAllWorkspaces: () => [
      { workspaceId: 'ws-a', subagentManager: { abortAll: () => { abortedA = true; } } } as any,
      { workspaceId: 'ws-b', subagentManager: { abortAll: () => { abortedB = true; } } } as any,
    ],
  });
  runner.abortAll(); reg.close();
  assert.equal(abortedA, true);
  assert.equal(abortedB, true);
});
