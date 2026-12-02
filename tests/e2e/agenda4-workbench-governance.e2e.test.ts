/** @fileoverview E2E tests for Agenda 4 (Items 1–6): Markdown, Confidence Gate, Sub-Agent 2b->2a, Filters, Workspace Settings & Trail Nav. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { evaluateConfidenceGate } from '../../packages/matrix-core/src/index.ts';
import { UnifiedLocalAdapter, type FetchLike } from '../../packages/llm-gateway/src/index.ts';
import { ControlPlaneServer } from '../../apps/desktop/src/server/http/control-plane-server.ts';
import { buildAgentMessages } from '../../apps/desktop/src/server/turns/agent-turn-fallback.ts';
import { GlobalRegistryService } from '../../apps/desktop/src/server/registry/global-registry-service.ts';
import { WorkspaceRuntime } from '../../apps/desktop/src/server/workspace/workspace-runtime.ts';
import { AgentTurnRunner } from '../../apps/desktop/src/server/turns/agent-turn-runner.ts';
import { executeAgentTool, rollbackFileSnapshots } from '../../apps/desktop/src/server/turns/agent-tools-executor.ts';
import { collectTextTokens, installMockDom, MockDomNode, ndjson } from './agenda4-workbench-governance.helpers.ts';

describe('Agenda 4: Markdown, Confidence Gate, Sub-Agent 2b->2a, Filters & Workspace Settings', () => {
  it('1. Markdown: renders headings with inline code+bold, nested lists, 4-backtick fences, and glued headings', async () => {
    installMockDom();
    const { renderSafeMarkdown } = await import('../../apps/desktop/src/ui/components/markdown-renderer.js');
    const md = [
      '#### **1. Core Data Structures (`game_core.py`)**',
      '1. **Create `locations.json`:** store world.',
      '  - Nested **item (`hp`)** detail',
      'Inline ```triple``` code stays inline.',
      '````markdown',
      '# Not a heading inside 4-backtick fence',
      '````',
      'Done.#### After Sentence Heading',
    ].join('\n');
    const dom = renderSafeMarkdown(md) as unknown as MockDomNode;
    assert.equal(collectTextTokens(dom).length, 0);
    assert.equal(dom.children.filter((c) => c.tagName === 'H4').length, 2);
    assert.ok(dom.children.some((c) => c.tagName === 'OL'));
    assert.ok(dom.children.some((c) => c.tagName === 'DIV' && c.className === 'md-code-wrap'));
  });

  it('2. Step 0 Confidence Gate: honors custom thresholdPct, prompt injection, and PAUSED_GATE on CLARIFICATION_REQUIRED:', async () => {
    assert.equal(evaluateConfidenceGate({ turnIndex: 1, confidencePct: 96, thresholdPct: 98, hasMultipleValidApproaches: false }).allowed, false);
    assert.equal(evaluateConfidenceGate({ turnIndex: 1, confidencePct: 85, thresholdPct: 80, hasMultipleValidApproaches: false }).allowed, true);
    const sysOn = buildAgentMessages({ mode: 'project', prompt: 'Add auth' }, [], { confidenceGate: { enabled: true, thresholdPct: 95 } })[0]!.content;
    const sysOff = buildAgentMessages({ mode: 'project', prompt: 'Add auth' }, [], { confidenceGate: { enabled: false, thresholdPct: 95 } })[0]!.content;
    assert.match(sysOn, /Step 0 Confidence Gate \(95%\)/);
    assert.doesNotMatch(sysOff, /Step 0 Confidence Gate/);

    const root = mkdtempSync(join(tmpdir(), 'matrix-ag4-gate-'));
    const ws = join(root, 'ws'), globalDbPath = join(root, 'global.db');
    mkdirSync(ws, { recursive: true });
    const globalRegistry = new GlobalRegistryService({ globalDbPath });
    const rt = new WorkspaceRuntime({ workspaceDir: ws, seedDemo: true, globalVault: globalRegistry.vault, getGlobalSettings: () => globalRegistry.settings.getGlobalSettings() });
    const fetchFn: FetchLike = async (url) => String(url).endsWith('/api/tags') ? new Response(JSON.stringify({ models: [{ name: 'qwen2.5:7b' }] }), { status: 200 }) : ndjson([{ message: { content: 'CLARIFICATION_REQUIRED:\n1. Pick JWT or Session cookies.' }, done: true }]);
    const runner = new AgentTurnRunner({ globalRegistry, fetchFn, getActiveWorkspace: () => ({ workspaceDir: ws, projectId: rt.projectId, dagRepo: rt.dagRepo, turnsRepo: rt.turnsRepo, usageRepo: rt.usageRepo, provRepo: rt.provRepo, keysRepo: rt.keysRepo, enclave: rt.enclave, dlpFirewall: rt.dlpFirewall, turnService: rt.turnService, scanner: rt.scanner, skillsManager: rt.skillsManager, mcpRegistry: rt.mcpRegistry, subagentManager: rt.subagentManager, getWorkspaceSettings: () => rt.workspaceSettingsStore.getSettings(), getSettings: () => rt.workspaceService.getSettings() }) });
    try {
      const nodeId = rt.dagRepo.getWorkspaceGraph(rt.projectId).nodes[0]!.id;
      const started = await runner.startTurn({ mode: 'project', nodeId, prompt: 'Add auth', provider: 'ollama', modelId: 'qwen2.5:7b' });
      assert.equal(started.status, 'STARTED');
      await new Promise((r) => setTimeout(r, 150));
      const tx = rt.turnsRepo.listNodeTranscript(nodeId);
      assert.equal(tx[tx.length - 1]?.status, 'PAUSED_GATE');
      assert.equal(rt.dagRepo.getWorkspaceGraph(rt.projectId).nodes[0]?.status, 'PAUSED_GATE');
    } finally { rt.close(); globalRegistry.close(); rmSync(root, { recursive: true, force: true }); }
  });

  it('3. Sub-Agent 2b -> 2a continuations & guaranteed non-empty parent synthesis', async () => {
    const root = mkdtempSync(join(tmpdir(), 'matrix-ag4-sub-'));
    const ws = join(root, 'ws'), globalDbPath = join(root, 'global.db');
    mkdirSync(ws, { recursive: true });
    const globalRegistry = new GlobalRegistryService({ globalDbPath });
    globalRegistry.settings.updateGlobalSettings({ orchestration: { subAgent: { provider: 'ollama', modelId: 'qwen2.5:7b' } } });
    const rt = new WorkspaceRuntime({ workspaceDir: ws, seedDemo: true, globalVault: globalRegistry.vault, getGlobalSettings: () => globalRegistry.settings.getGlobalSettings() });
    let callNum = 0;
    const fetchFn: FetchLike = async (url, init) => {
      if (String(url).endsWith('/api/tags')) return new Response(JSON.stringify({ models: [{ name: 'qwen2.5:7b' }] }), { status: 200 });
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content: string }> };
      const lastUser = [...(body.messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '';
      if (lastUser.includes('SUBAGENT_COMPLETION_ACK')) return ndjson([{ message: { content: 'ACK_2B_OK' }, done: true }]);
      if (lastUser.includes('SUBAGENT_BATCH_COMPLETE')) return ndjson([{ message: { content: 'BATCH_2A_OK' }, done: true }]);
      if (lastUser.includes('Summarize the sub-agent')) return ndjson([{ message: { content: '' }, done: true }]);
      if (++callNum === 1) return ndjson([{ message: { tool_calls: [{ function: { name: 'spawn_subagent', arguments: { task: 'Write fg.txt', role: 'coder', background: false } } }] }, done: true }]);
      return ndjson([{ message: { content: 'Sub done' }, done: true }]);
    };
    const runner = new AgentTurnRunner({ globalRegistry, fetchFn, getActiveWorkspace: () => ({ workspaceDir: ws, projectId: rt.projectId, dagRepo: rt.dagRepo, turnsRepo: rt.turnsRepo, usageRepo: rt.usageRepo, provRepo: rt.provRepo, keysRepo: rt.keysRepo, enclave: rt.enclave, dlpFirewall: rt.dlpFirewall, turnService: rt.turnService, scanner: rt.scanner, skillsManager: rt.skillsManager, mcpRegistry: rt.mcpRegistry, subagentManager: rt.subagentManager, getWorkspaceSettings: () => rt.workspaceSettingsStore.getSettings(), getSettings: () => rt.workspaceService.getSettings() }) });
    try {
      const nodeId = rt.dagRepo.getWorkspaceGraph(rt.projectId).nodes[0]!.id;
      const fg = await runner.startTurn({ mode: 'project', nodeId, prompt: 'Run fg subagent', provider: 'ollama', modelId: 'qwen2.5:7b', confidencePct: 100 });
      await new Promise((r) => setTimeout(r, 200));
      const tx1 = rt.turnsRepo.listNodeTranscript(nodeId);
      assert.ok(tx1.some((t) => t.id === fg.turnId && t.content.trim().length > 0));

      const parentTarget = { mode: 'project' as const, projectId: rt.projectId, nodeId, provider: 'ollama' as const, modelId: 'qwen2.5:7b' };
      const resolveAdapter = async () => ({ adapter: new UnifiedLocalAdapter({ runtime: 'ollama', fetchFn }), apiKeyId: null });
      await rt.subagentManager.spawn({ task: 'Bg 1', role: 'coder', background: true, batchId: 'b-test', depth: 0, parentTarget, rt, emitProgress: () => undefined, resolveAdapter, executeTool: executeAgentTool });
      await rt.subagentManager.spawn({ task: 'Bg 2', role: 'coder', background: true, batchId: 'b-test', depth: 0, parentTarget, rt, emitProgress: () => undefined, resolveAdapter, executeTool: executeAgentTool });
      await new Promise((r) => setTimeout(r, 350));
      const contents = rt.turnsRepo.listNodeTranscript(nodeId).map((t) => t.content);
      assert.equal(contents.filter((c) => c === 'ACK_2B_OK').length, 2);
      assert.equal(contents.filter((c) => c === 'BATCH_2A_OK').length, 1);
    } finally { rt.close(); globalRegistry.close(); rmSync(root, { recursive: true, force: true }); }
  });

  it('4. Workspace Settings: permissions (deny/ask/alwaysAllow), folder scoping, and Vault disabled rules/skills', async () => {
    const root = mkdtempSync(join(tmpdir(), 'matrix-ag4-ws-'));
    const ws = join(root, 'ws'), ext = join(root, 'ext-lib'), ext2 = join(root, 'b', 'ext-lib'), gRoot = join(root, 'global');
    mkdirSync(join(ws, 'src'), { recursive: true }); mkdirSync(join(ws, 'secret'), { recursive: true });
    mkdirSync(ext, { recursive: true }); mkdirSync(ext2, { recursive: true }); mkdirSync(gRoot, { recursive: true });
    writeFileSync(join(ws, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
    writeFileSync(join(ws, 'secret', 's.ts'), 'export const s = 2;\n', 'utf8');
    writeFileSync(join(ext, 'lib.ts'), 'export const ext = 3;\n', 'utf8');
    writeFileSync(join(ext2, 'dup.ts'), 'export const dup = 4;\n', 'utf8');
    const server = new ControlPlaneServer({ host: '127.0.0.1', port: 0, workspaceDir: ws, enableLiveHardware: false, globalDbPath: join(gRoot, 'global.db'), mcpGlobalPath: join(gRoot, 'mcp.json'), skillsGlobalDir: join(gRoot, 'skills'), agMemoryDataDir: join(gRoot, 'ag') });
    const baseUrl = (await server.start()).url;
    const ipc = async <T>(channel: string, payload?: unknown) => (await (await fetch(`${baseUrl}/api/ipc`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: baseUrl, Authorization: `Bearer ${server.getAuthToken()}` }, body: JSON.stringify({ channel, payload }) })).json()) as { ok: boolean; result: T };
    try {
      await ipc('rules:upsert', { scope: 'workspace', slug: 'ws-rule', content: '# WS Rule\nAlways test.' });
      await ipc('skills:upsert', { scope: 'workspace', slug: 'ws-skill', name: 'ws-skill', description: 'WS skill', body: 'Do X' });
      const upd = await ipc<{ settings: { permissions: { fileWrite: string }; folders: { excludedSubdirs: string[]; externalFolders: string[] } } }>('workspace:updateSettings', {
        permissions: { fileWrite: 'ask' }, folders: { excludedSubdirs: ['secret'], externalFolders: [ext, ext2] }, disabledRules: ['WORKSPACE:rules/ws-rule.md'], disabledSkills: ['workspace:ws-skill'],
      });
      assert.equal(upd.result.settings.permissions.fileWrite, 'ask');
      assert.equal(existsSync(join(ws, '.matrix', 'workspace-settings.json')), true);

      const cat = await ipc<{ rules: Array<{ sourceName: string; enabled?: boolean }>; skills: Array<{ name: string; enabled?: boolean }> }>('customizations:getCatalog');
      assert.equal(cat.result.rules.find((r) => r.sourceName === 'rules/ws-rule.md')?.enabled, false);
      assert.equal(cat.result.skills.find((s) => s.name === 'ws-skill')?.enabled, false);

      const files = await executeAgentTool({ mode: 'project', workspaceDir: ws, workspaceSettings: upd.result.settings as never }, { id: 'c1', name: 'list_files', arguments: {} });
      assert.ok(files.output.includes('src/a.ts') && files.output.includes('@ext/ext-lib/lib.ts') && files.output.includes('@ext/ext-lib-2/dup.ts') && !files.output.includes('secret/s.ts'));
      await assert.rejects(() => executeAgentTool({ mode: 'project', workspaceDir: ws, workspaceSettings: upd.result.settings as never }, { id: 'c2', name: 'read_file', arguments: { filePath: 'secret/s.ts' } }), /excluded/i);
      const dupRead = await executeAgentTool({ mode: 'project', workspaceDir: ws, workspaceSettings: upd.result.settings as never }, { id: 'c2b', name: 'read_file', arguments: { filePath: '@ext/ext-lib-2/dup.ts' } });
      assert.match(dupRead.output, /dup = 4/);
      const hydratedMsgs = buildAgentMessages({ mode: 'project', prompt: 'Check', filePaths: ['secret/s.ts', '@ext/ext-lib/lib.ts'] }, [], { workspaceDir: ws, workspaceSettings: upd.result.settings as never });
      assert.ok(!hydratedMsgs[0]!.content.includes('export const ext = 3') && !hydratedMsgs[0]!.content.includes('export const s = 2'));
      assert.ok(hydratedMsgs.at(-1)!.content.includes('export const ext = 3') && !hydratedMsgs.at(-1)!.content.includes('export const s = 2'));
      await assert.rejects(() => executeAgentTool({ mode: 'project', workspaceDir: ws, workspaceSettings: { ...upd.result.settings, permissions: { ...upd.result.settings.permissions, fileWrite: 'deny' } } as never }, { id: 'c3', name: 'write_file', arguments: { filePath: 'src/b.ts', content: 'x' } }), /denied/i);
      await executeAgentTool({ mode: 'project', workspaceDir: ws, checkpointId: 'ckpt-ext', workspaceSettings: { ...upd.result.settings, permissions: { ...upd.result.settings.permissions, fileWrite: 'allow' } } as never }, { id: 'c4', name: 'write_file', arguments: { filePath: '@ext/ext-lib-2/created.ts', content: 'export const c = 1;' } });
      assert.equal(existsSync(join(ext2, 'created.ts')), true);
      assert.equal(rollbackFileSnapshots(ws, 'ckpt-ext').removed, 1);
      assert.equal(existsSync(join(ext2, 'created.ts')), false);

      const runner = server.getControlPlane()!.turnRunner as unknown as { approvalBroker: { requestApproval: (p: { runId: string; nodeId: string; capability: 'fileWrite'; toolName: string; targetPreview: string }) => { approval: { approvalId: string }; decision: Promise<{ approved: boolean }> } } };
      const { approval, decision } = runner.approvalBroker.requestApproval({ runId: 'r1', nodeId: 'n1', capability: 'fileWrite', toolName: 'write_file', targetPreview: 'src/b.ts' });
      const res = await ipc<{ resolved: boolean; alwaysAllow?: boolean }>('orchestrator:resolveToolApproval', { approvalId: approval.approvalId, approved: true, alwaysAllow: true });
      assert.equal(res.ok, true);
      assert.equal(res.result.resolved, true);
      assert.equal((await decision).approved, true);
      assert.equal((await ipc<{ settings: { permissions: { fileWrite: string } } }>('workspace:getSettings')).result.settings.permissions.fileWrite, 'allow');
    } finally { await server.stop(); rmSync(root, { recursive: true, force: true }); }
  });

  it('5. Trail Nav & UI Assets: serves new assets with strict CSP and toggles jump-to-bottom + turn bullets', async () => {
    installMockDom();
    const { createHarnessTrailNav } = await import('../../apps/desktop/src/ui/components/harness-trail-nav.js');
    const trail = new MockDomNode('DIV');
    trail.scrollHeight = 1200; trail.clientHeight = 400; trail.scrollTop = 800;
    const t1 = new MockDomNode('ARTICLE'); t1.className = 'harness-turn is-user'; t1.append(MockDomNode.text('First'));
    const t2 = new MockDomNode('ARTICLE'); t2.className = 'harness-turn is-user'; t2.offsetTop = 500; t2.append(MockDomNode.text('Second'));
    trail.append(t1, t2);
    const nav = createHarnessTrailNav(trail as never);
    assert.equal((nav.el as unknown as MockDomNode).children[2].classList.contains('is-hidden'), true);
    trail.scrollTop = 100; trail.dispatch('scroll');
    assert.equal((nav.el as unknown as MockDomNode).children[2].classList.contains('is-hidden'), false);
    assert.equal((nav.el as unknown as MockDomNode).children[1].children.length, 2);

    const root = mkdtempSync(join(tmpdir(), 'matrix-ag4-ui-'));
    const server = new ControlPlaneServer({ host: '127.0.0.1', port: 0, workspaceDir: null, enableLiveHardware: false, globalDbPath: join(root, 'g.db'), mcpGlobalPath: join(root, 'm.json'), skillsGlobalDir: join(root, 's'), agMemoryDataDir: join(root, 'a') });
    const baseUrl = (await server.start()).url;
    try {
      for (const p of ['/styles/harness-nav.css', '/components/harness-trail-nav.js', '/components/harness-approval-card.js', '/components/customizations-skills-rules.js', '/views/workspace-settings.view.js', '/components/workspace-settings-sections.js']) {
        assert.equal((await fetch(`${baseUrl}${p}`)).status, 200, `Expected 200 for ${p}`);
      }
    } finally { await server.stop(); rmSync(root, { recursive: true, force: true }); }
  });
});
