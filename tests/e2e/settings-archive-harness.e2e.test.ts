/**
 * @fileoverview E2E suite for Phase 14: Clean Workspaces, Archive/Delete Lifecycle,
 * Global+Project Settings Inheritance, FinOps Spend Series, @/ Search & Compaction,
 * Real Sandbox Execution, Vault Key Warning, and macOS traffic-light removal.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlPlaneServer } from '../../apps/desktop/src/server/http/control-plane-server.ts';
import { bindServerAuth, ipcOk, readSseEvents } from './workbench-harness-d14.helpers.ts';

const NEW_UI_ASSETS = [
  { path: '/styles/views/settings-palette.css', mime: 'text/css' },
  { path: '/views/settings.view.js', mime: 'application/javascript' },
  { path: '/components/settings/settings-tabs-core.js', mime: 'application/javascript' },
  { path: '/components/settings/settings-tabs-extra.js', mime: 'application/javascript' },
  { path: '/components/modals/confirm-modal.js', mime: 'application/javascript' },
  { path: '/components/finops/finops-charts.js', mime: 'application/javascript' },
  { path: '/components/harness/composer-palette.js', mime: 'application/javascript' },
];

describe('Phase 14: Archive/Remove, Full Settings, FinOps Series, @/ Composer & Clean Harness E2E', () => {
  let tempRoot = '', wsClean = '', wsOther = '', baseUrl = '';
  let server: ControlPlaneServer | null = null;

  before(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'matrix-p14-e2e-'));
    wsClean = join(tempRoot, 'clean-ws');
    wsOther = join(tempRoot, 'other-ws');
    const globalRoot = join(tempRoot, 'global');
    mkdirSync(join(wsClean, 'src', 'utils'), { recursive: true });
    mkdirSync(join(wsOther, '.matrix', 'worktrees', 'arena-1'), { recursive: true });
    mkdirSync(globalRoot, { recursive: true });
    writeFileSync(join(wsClean, 'package.json'), JSON.stringify({ name: 'clean-ws', type: 'module', engines: { node: '>=24.0.0' } }), 'utf8');
    writeFileSync(join(wsClean, 'src', 'utils', 'alpha.ts'), 'export const alpha = 1;\n', 'utf8');
    writeFileSync(join(wsOther, 'README.md'), '# Keep Source Safe\n', 'utf8');
    writeFileSync(join(wsOther, '.matrix', 'worktrees', 'arena-1', 'tmp.txt'), 'wt', 'utf8');
    server = new ControlPlaneServer({
      host: '127.0.0.1', port: 0, workspaceDir: wsClean, enableLiveHardware: false,
      globalDbPath: join(globalRoot, 'global.db'), mcpGlobalPath: join(globalRoot, 'mcp.json'),
      skillsGlobalDir: join(globalRoot, 'skills'), agMemoryDataDir: join(globalRoot, 'ag-memory'),
    });
    baseUrl = bindServerAuth((await server.start()).url, server);
  });

  after(async () => {
    try { await server?.stop(); } finally { if (tempRoot) rmSync(tempRoot, { recursive: true, force: true }); }
  });

  it('1. starts clean with 0 fake data, removes macOS topbar dots, and serves new UI assets', async () => {
    const html = await (await fetch(`${baseUrl}/`)).text();
    assert.equal(html.includes('os-dots'), false, 'macOS 3-dot element must be removed');
    assert.equal(html.includes('os-dot'), false, 'macOS dot classes must be removed');
    assert.equal(html.includes('feat-oauth-provenance'), false, 'Hardcoded demo feature must be removed from HTML');
    for (const a of NEW_UI_ASSETS) {
      const r = await fetch(`${baseUrl}${a.path}`);
      assert.equal(r.status, 200, `Missing asset ${a.path}`);
      assert.ok((r.headers.get('content-type') ?? '').includes(a.mime));
    }
    const keys = await ipcOk<unknown[]>(baseUrl, 'vault:listMaskedKeys');
    assert.equal(keys.result.length, 0);
    const autos = await ipcOk<unknown[]>(baseUrl, 'automation:list');
    assert.equal(autos.result.length, 0);
    const health = (await (await fetch(`${baseUrl}/api/health`)).json()) as { projectId: string };
    assert.ok(health.projectId);
    const graph = await ipcOk<{ nodes: Array<{ type?: string }>; edges: unknown[] }>(baseUrl, 'dag:getWorkspaceGraph', {});
    assert.equal(graph.result.nodes.filter((n) => n.type !== 'MemoryADRNode').length, 0);
  });

  it('2. supports Global + Project Settings inheritance and reset', async () => {
    const init = await ipcOk<{ global: { maxAgentSteps: number; uiDensity: string }; effective: { maxAgentSteps: number } }>(baseUrl, 'settings:getEffective');
    assert.equal(init.result.global.maxAgentSteps, 50);
    assert.equal(init.result.global.uiDensity, 'cozy');

    const updGlob = await ipcOk<{ global: { maxAgentSteps: number; dailyBudgetUsd: number }; effective: { maxAgentSteps: number; dailyBudgetUsd: number } }>(
      baseUrl, 'settings:updateGlobal', { maxAgentSteps: 12, dailyBudgetUsd: 25, uiDensity: 'compact' },
    );
    assert.equal(updGlob.result.global.maxAgentSteps, 12);
    assert.equal(updGlob.result.effective.dailyBudgetUsd, 25);

    const updProj = await ipcOk<{ global: { maxAgentSteps: number }; projectOverrides: { maxAgentSteps?: number }; effective: { maxAgentSteps: number } }>(
      baseUrl, 'settings:updateProjectOverrides', { maxAgentSteps: 6 },
    );
    assert.equal(updProj.result.global.maxAgentSteps, 12);
    assert.equal(updProj.result.projectOverrides.maxAgentSteps, 6);
    assert.equal(updProj.result.effective.maxAgentSteps, 6);

    const reset = await ipcOk<{ effective: { maxAgentSteps: number } }>(baseUrl, 'settings:resetProjectOverrides');
    assert.equal(reset.result.effective.maxAgentSteps, 12);
  });

  it('3. archives, restores, reparents, cascade-deletes DAG nodes, quick chat chats, and removes projects safely', async () => {
    const rootNode = await ipcOk<{ node: { id: string } }>(baseUrl, 'conversation:createNode', { title: 'Lifecycle Root', phase: 'DESIGN' });
    const nA = await ipcOk<{ node: { id: string } }>(baseUrl, 'conversation:createNode', { title: 'Parent A', parentNodeId: rootNode.result.node.id });
    const nB = await ipcOk<{ node: { id: string } }>(baseUrl, 'conversation:createNode', { title: 'Child B', parentNodeId: nA.result.node.id });
    const nC = await ipcOk<{ node: { id: string } }>(baseUrl, 'conversation:createNode', { title: 'Grandchild C', parentNodeId: nB.result.node.id });

    await ipcOk(baseUrl, 'conversation:setArchived', { nodeId: nB.result.node.id, archived: true, cascade: false });
    const archived1 = await ipcOk<{ nodes: Array<{ id: string }> }>(baseUrl, 'conversation:listArchived');
    assert.ok(archived1.result.nodes.some((n) => n.id === nB.result.node.id));
    await ipcOk(baseUrl, 'conversation:setArchived', { nodeId: nB.result.node.id, archived: false, cascade: false });

    const delReparent = await ipcOk<{ deleted: boolean; deletedNodeIds: string[]; reparentedNodeIds: string[] }>(baseUrl, 'conversation:deleteNode', { nodeId: nB.result.node.id, cascade: false });
    assert.equal(delReparent.result.deleted, true);
    assert.deepEqual(delReparent.result.deletedNodeIds, [nB.result.node.id]);
    assert.ok(delReparent.result.reparentedNodeIds.includes(nC.result.node.id));

    const delCascade = await ipcOk<{ deleted: boolean; deletedNodeIds: string[] }>(baseUrl, 'conversation:deleteNode', { nodeId: nA.result.node.id, cascade: true });
    assert.equal(delCascade.result.deleted, true);
    assert.ok(delCascade.result.deletedNodeIds.includes(nA.result.node.id) && delCascade.result.deletedNodeIds.includes(nC.result.node.id));

    await ipcOk(baseUrl, 'conversation:setArchived', { nodeId: rootNode.result.node.id, archived: true, cascade: false });
    const archRoot = await ipcOk<{ nodes: Array<{ id: string }> }>(baseUrl, 'conversation:listArchived');
    assert.ok(archRoot.result.nodes.some((n) => n.id === rootNode.result.node.id));
    const delRoot = await ipcOk<{ deleted: boolean }>(baseUrl, 'conversation:deleteNode', { nodeId: rootNode.result.node.id, cascade: true });
    assert.equal(delRoot.result.deleted, true);

    const imp = await ipcOk<{ conversation: { id: string } }>(baseUrl, 'quickChat:create', { title: 'Disposable Chat' });
    const delImp = await ipcOk<{ deleted: boolean }>(baseUrl, 'quickChat:delete', { conversationId: imp.result.conversation.id });
    assert.equal(delImp.result.deleted, true);

    await ipcOk(baseUrl, 'workspace:switchProject', { workspaceDir: wsOther });
    await ipcOk(baseUrl, 'workspace:switchProject', { workspaceDir: wsClean });
    const rem = await ipcOk<{ removed: boolean; removedWorktrees: number }>(baseUrl, 'workspace:remove', { workspaceDir: wsOther, deleteWorktrees: true });
    assert.equal(rem.result.removed, true);
    assert.equal(rem.result.removedWorktrees, 1);
    assert.equal(existsSync(join(wsOther, 'README.md')), true, 'User source directory files must never be deleted');
    assert.equal(existsSync(join(wsOther, '.matrix', 'worktrees')), false, 'Matrix worktrees should be cleaned when opted in');
  });

  it('4. emits vault-key warning with zero fake cost, compacts nodes, searches files, detects stack, builds FinOps series, and runs real sandbox commands', async () => {
    const rootNode = await ipcOk<{ node: { id: string } }>(baseUrl, 'conversation:createNode', { title: 'Harness Verification', phase: 'DESIGN' });
    const started = await ipcOk<{ status: string; runId?: string }>(baseUrl, 'orchestrator:startTurn', { mode: 'project', nodeId: rootNode.result.node.id, prompt: 'Hello without keys', confidencePct: 98 });
    const frames = await readSseEvents(baseUrl, started.result.runId!);
    const done = (frames.find((f) => f.event === 'turn_completed')?.data as { payload?: { warning?: string; costUsd?: number; content?: string } } | undefined)?.payload;
    assert.equal(done?.warning, 'NO_VAULT_KEY');
    assert.equal(done?.costUsd, 0);
    assert.match(done?.content ?? '', /No API Keys Added to Vault/i);

    const compact = await ipcOk<{ compactedTurns: number; handoffMarkdown: string }>(baseUrl, 'conversation:compactNode', { nodeId: rootNode.result.node.id });
    assert.ok(compact.result.compactedTurns >= 2);
    assert.match(compact.result.handoffMarkdown, /<MATRIX_COGNITIVE_HANDOFF>/);

    const search = await ipcOk<{ files: string[] }>(baseUrl, 'workspace:searchFiles', { query: 'alpha' });
    assert.ok(search.result.files.includes('src/utils/alpha.ts'));
    const stack = await ipcOk<{ tags: string[] }>(baseUrl, 'workspace:detectStack');
    assert.ok(stack.result.tags.some((t) => t.startsWith('Node')) && stack.result.tags.includes('ESM'));

    const today = new Date().toISOString().slice(0, 10);
    const fin = await ipcOk<{ spendSeries?: unknown[]; totals: { dailySpendUsd: number } }>(baseUrl, 'dashboard:getFinOpsSummary', { dateDay: today, dateMonth: today.slice(0, 7), timeframe: 'today' });
    assert.ok(Array.isArray(fin.result.spendSeries));
    assert.equal(fin.result.totals.dailySpendUsd, 0);

    const realExec = await ipcOk<{ executed: boolean; output: string }>(baseUrl, 'sandbox:execCommand', { command: 'node -e "console.log(40+2)"', bypassSandbox: true });
    assert.equal(realExec.result.executed, true);
    assert.equal(realExec.result.output.trim(), '42');
  });
});
