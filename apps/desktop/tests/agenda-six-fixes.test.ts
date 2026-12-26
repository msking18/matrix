import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getModelPricing } from '../../../packages/metering/src/index.ts';
import { buildGeminiPayload } from '../../../packages/llm-gateway/src/adapters/gemini.adapter.ts';
import { isFreeModel } from '../src/server/registry/model-discovery.helper.ts';
import { BackgroundTaskManager } from '../src/server/turns/runtime/background-task-manager.ts';
import { createProjectFolderAuthorizer } from '../src/server/turns/guards/folder-permission.helper.ts';
import { ToolApprovalBroker } from '../src/server/turns/guards/tool-approval-broker.ts';
import { enqueueSubAgentContinuations, NodeContinuationQueue } from '../src/server/turns/turn-continuation-queue.ts';
import { resolveSubAgentModel } from '../src/server/subagents/subagent-runner.ts';
import { SubAgentManager } from '../src/server/subagents/subagent-manager.ts';
import { DEFAULT_MATRIX_SETTINGS } from '../src/server/registry/global-settings-store.ts';
import { runMaxStepsWrapUp } from '../src/server/turns/turn-runner-helpers.ts';
import { renderSafeMarkdown } from '../src/ui/components/core/markdown-renderer.js';

function createMinimalDoc() {
  const mkNode = (tag: string) => {
    const el: Record<string, unknown> = {
      tagName: tag.toUpperCase(), children: [] as unknown[], attributes: {} as Record<string, string>,
      className: '', textContent: '',
      setAttribute(k: string, v: string) { (el.attributes as Record<string, string>)[k] = v; },
      appendChild(c: unknown) {
        const node = c as { tagName?: string; children?: unknown[] };
        if (node?.tagName === 'FRAGMENT' && Array.isArray(node.children)) (el.children as unknown[]).push(...node.children);
        else (el.children as unknown[]).push(c);
        return c;
      },
      append(...items: unknown[]) {
        for (const x of items) {
          const node = x as { tagName?: string; children?: unknown[] };
          if (typeof x === 'string') (el.children as unknown[]).push({ nodeType: 3, textContent: x });
          else if (node?.tagName === 'FRAGMENT' && Array.isArray(node.children)) (el.children as unknown[]).push(...node.children);
          else (el.children as unknown[]).push(x);
        }
      },
      replaceChildren(...items: unknown[]) { (el.children as unknown[]).length = 0; el.append(...items); },
    };
    return el;
  };
  return {
    createElement: (tag: string) => mkNode(tag),
    createTextNode: (t: string) => ({ nodeType: 3, textContent: t }),
    createDocumentFragment: () => mkNode('fragment'),
  };
}

describe('7-Component Agenda Fixes', () => {
  it('1. Pricing catalog & discovery FREE badge do not mark direct cloud models free', () => {
    const g4 = getModelPricing('gemini', 'gemini-4-hydrogen');
    assert.ok(g4.inputPer1mUsd > 0 && g4.outputPer1mUsd > 0);
    assert.equal(isFreeModel({ provider: 'gemini', modelId: 'gemini-4-hydrogen', inputCostPer1mUsd: 0, outputCostPer1mUsd: 0 }), false);
    assert.equal(isFreeModel({ provider: 'openrouter', modelId: 'meta/llama:free', inputCostPer1mUsd: 0, outputCostPer1mUsd: 0 }), true);
    assert.equal(isFreeModel({ provider: 'ollama', modelId: 'llama3.2', inputCostPer1mUsd: 0, outputCostPer1mUsd: 0 }), true);
  });

  it('2. Markdown loose ordered lists preserve sequential numbering across blank lines', () => {
    const doc = createMinimalDoc();
    (globalThis as Record<string, unknown>).document = doc;
    try {
      const view = renderSafeMarkdown('1. First\n\n   continuation\n\n2. Second\n\n3. Third') as unknown as { children: Array<{ tagName: string; children: unknown[] }> };
      const ols = view.children.filter((c) => c.tagName === 'OL');
      assert.equal(ols.length, 1);
      assert.equal(ols[0]!.children.length, 3);
    } finally { delete (globalThis as Record<string, unknown>).document; }
  });

  it('3. Gemini payload echoes thoughtSignature & coalesces consecutive tool responses', () => {
    const payload = buildGeminiPayload({
      modelId: 'gemini-3-flash', role: 'coder',
      messages: [
        { role: 'user', content: 'run two tools' },
        { role: 'assistant', content: '', toolCalls: [
          { id: 'c1', name: 'read_file', arguments: { filePath: 'a.ts' }, thoughtSignature: 'sig-1' },
          { id: 'c2', name: 'read_file', arguments: { filePath: 'b.ts' }, thoughtSignature: 'sig-2' },
        ] },
        { role: 'tool', toolCallId: 'c1', toolName: 'read_file', content: 'A' },
        { role: 'tool', toolCallId: 'c2', toolName: 'read_file', content: 'B' },
      ],
    });
    const contents = payload.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    assert.equal(contents.length, 3);
    assert.equal(contents[1]!.role, 'model');
    assert.equal(contents[1]!.parts[0]!.thoughtSignature, 'sig-1');
    assert.equal(contents[2]!.role, 'user');
    assert.equal(contents[2]!.parts.length, 2);
  });

  it('3b. Sub-agent model precedence & continuation queue serialization/clearNode', async () => {
    const resolved = resolveSubAgentModel(
      { orchestration: { subAgent: { provider: 'gemini', modelId: 'gemini-2.5-pro' }, roleOverrides: { reviewer: { provider: 'gemini', modelId: 'gemini-2.5-pro' } } } },
      'reviewer',
      { provider: 'gemini', modelId: 'gemini-2.5-flash' },
      { orchestration: { subAgent: { provider: 'gemini', modelId: 'gemini-4-hydrogen', thinkingLevel: 'high' } } },
    );
    assert.equal(resolved.modelId, 'gemini-4-hydrogen');
    assert.equal(resolved.thinkingLevel, 'high');

    const q = new NodeContinuationQueue();
    let ran = false;
    q.enqueue('n1', async () => { await new Promise((r) => setTimeout(r, 20)); });
    q.enqueue('n1', async () => { ran = true; });
    q.clearNode('n1');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(ran, false);

    let activeWaited = false;
    enqueueSubAgentContinuations({
      evt: { isBackground: true, parentTarget: { mode: 'project', projectId: 'p1', nodeId: 'n2', provider: 'gemini', modelId: 'gemini-4-hydrogen' }, receipt: { subagentId: 's1', parentNodeId: 'n2', batchId: 'b1', role: 'coder', task: 't', status: 'COMPLETED', ok: true, editedFiles: [], stepsExecuted: 1, summaryExcerpt: 'ok', issuesDetected: [], completedAt: new Date().toISOString() }, batchStatus: { batchId: 'b1', totalInBatch: 1, completedCount: 1, failedCount: 0, batchComplete: true, receipts: [] } },
      queue: q,
      getWs: () => ({ projectId: 'p1', turnsRepo: {} as never }),
      createStore: () => ({ createTurn: () => ({}) }),
      startTurn: async () => ({ runId: 'r2', turnId: 't2' }),
      awaitRun: async () => { activeWaited = true; },
      getActiveRunId: () => 'r1',
      emitNodeEvent: () => undefined,
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(activeWaited, true);
  });

  it('4. Blanket folder-level permissions allow root & prompt once for external folders', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mtx-perm-'));
    try {
      const broker = new ToolApprovalBroker();
      let prompts = 0;
      const auth = createProjectFolderAuthorizer({
        runId: 'run-1', nodeId: 'n1', workspaceRoot: dir, workspaceSettings: { permissions: { fileRead: 'ask', fileWrite: 'ask' } },
        approvalBroker: broker, signal: new AbortController().signal,
        emitStatus: (p) => {
          if (p.state === 'TOOL_APPROVAL_REQUIRED') {
            prompts++;
            setImmediate(() => broker.resolveApproval(String(p.approvalId), { approved: true, alwaysAllow: true }));
          }
        },
      });
      const r1 = await auth('fileWrite', { id: '1', name: 'write_file', arguments: { filePath: 'a.txt' } });
      const r2 = await auth('fileWrite', { id: '2', name: 'write_file', arguments: { filePath: 'sub/b.txt' } });
      assert.equal(r1.allowed, true);
      assert.equal(r2.allowed, true);
      assert.equal(prompts, 1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('5. BackgroundTaskManager runs shell commands async, persists, and clears', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mtx-btm-'));
    try {
      const storePath = join(dir, 'tasks.json');
      const btm = new BackgroundTaskManager();
      btm.setStorePath(storePath);
      const res = await btm.runShellCommand({ command: 'node -e "console.log(42)"', cwd: dir, nodeId: 'n1', bypassSandbox: true });
      assert.equal(res.ok, true);
      assert.match(res.stdout, /42/);
      assert.equal(btm.list().length, 1);
      const persisted = JSON.parse(readFileSync(storePath, 'utf8')) as unknown[] | { tasks?: unknown[] };
      const persistedList = Array.isArray(persisted) ? persisted : (persisted.tasks ?? []);
      assert.equal(persistedList.length, 1);
      btm.clear();
      assert.equal(btm.list().length, 0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('6. SubAgentManager list(includeTerminal) & dismiss', () => {
    const mgr = new SubAgentManager();
    assert.deepEqual(mgr.list(undefined, false), []);
    assert.deepEqual(mgr.list(undefined, true), []);
    assert.equal(mgr.dismiss('nonexistent'), false);
  });

  it('7. Thinking mode UI files preserve thinkingLevel and support Orchestrator/Sub-Agent defaults', () => {
    const settingsJs = readFileSync(join(process.cwd(), 'apps/desktop/src/ui/components/settings/settings-tabs-core.js'), 'utf8');
    const switcherJs = readFileSync(join(process.cwd(), 'apps/desktop/src/ui/components/llm/llm-switcher.js'), 'utf8');
    assert.match(settingsJs, /(Planner|Orchestrator) Default Thinking/);
    assert.match(settingsJs, /Sub-Agent Default Thinking/);
    assert.match(switcherJs, /updateRoleOrch/);
  });

  it('8. maxAgentSteps defaults to 50 and runMaxStepsWrapUp prevents silent empty completion', async () => {
    assert.equal(DEFAULT_MATRIX_SETTINGS.maxAgentSteps, 50);
    let streamed = '';
    const out = await runMaxStepsWrapUp({
      apiKeyId: null, modelId: 'gemini-4-hydrogen', role: 'coder', messages: [{ role: 'user', content: 'fix' }],
      maxSteps: 25, signal: new AbortController().signal, scrub: (s) => s,
      onText: (t) => { streamed += t; }, onUsage: () => undefined,
    });
    assert.match(out, /25 steps/);
    assert.equal(streamed, out);
  });
});
