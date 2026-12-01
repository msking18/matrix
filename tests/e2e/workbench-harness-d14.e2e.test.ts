/**
 * @fileoverview End-to-end verification suite for Phase 13 (ADR D14): Launchpad, directory
 * browser, Impromptu SSE streaming & Promote-to-Project, Canvas layout & Automations,
 * MCP probe/pinning & Skills CRUD, dual-scope `.ag-memory-mcp`, model switcher, and FinOps.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlPlaneServer } from '../../apps/desktop/src/server/http/control-plane-server.ts';
import { bindServerAuth, D14_NEW_UI_ASSETS, ipcOk, postIpc, readSseEvents, seedAgMemoryFixtures } from './workbench-harness-d14.helpers.ts';

describe('ADR D14 Interactive Workbench, Canvas & SSE Harness E2E', () => {
  let tempRoot = '', wsInitial = '', promoteParent = '', agMemDir = '';
  let server: ControlPlaneServer | null = null;
  let baseUrl = '';
  let promotedNodeId = '', promotedDir = '';

  before(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'matrix-d14-e2e-'));
    wsInitial = join(tempRoot, 'ws-initial');
    promoteParent = join(tempRoot, 'promoted-parent');
    agMemDir = join(tempRoot, 'ag-memory');
    const globalRoot = join(tempRoot, 'matrix-global');
    mkdirSync(wsInitial, { recursive: true });
    mkdirSync(promoteParent, { recursive: true });
    mkdirSync(globalRoot, { recursive: true });
    server = new ControlPlaneServer({
      host: '127.0.0.1', port: 0, workspaceDir: wsInitial, enableLiveHardware: false,
      globalDbPath: join(globalRoot, 'global.db'), mcpGlobalPath: join(globalRoot, 'mcp.json'),
      skillsGlobalDir: join(globalRoot, 'skills'), agMemoryDataDir: agMemDir,
    });
    baseUrl = bindServerAuth((await server.start()).url, server);
  });

  after(async () => {
    try { await server?.stop(); } finally {
      if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('1. serves all Wave 4/5 UI assets with strict CSP and safe MIME types', async () => {
    const rootRes = await fetch(`${baseUrl}/`);
    assert.equal(rootRes.status, 200);
    const csp = rootRes.headers.get('content-security-policy') ?? '';
    assert.match(csp, /script-src 'self'/);
    assert.doesNotMatch(csp, /script-src[^;]*'unsafe-inline'/);
    for (const asset of D14_NEW_UI_ASSETS) {
      const res = await fetch(`${baseUrl}${asset.path}`);
      assert.equal(res.status, 200, `Expected HTTP 200 for ${asset.path}`);
      assert.ok((res.headers.get('content-type') ?? '').includes(asset.mime), `Unexpected MIME for ${asset.path}`);
      assert.ok((await res.text()).trim().length > 40, `Expected non-empty content for ${asset.path}`);
    }
  });

  it('2. lists/creates directories safely and blocks path traversal', async () => {
    const listed = await ipcOk<{ currentPath: string; entries: Array<{ name: string }> }>(baseUrl, 'workspace:listDir', { dirPath: tempRoot });
    assert.ok(listed.result.entries.some((e) => e.name === 'ws-initial'));
    const created = await ipcOk<{ createdPath: string; name: string }>(baseUrl, 'workspace:createDir', { parentPath: tempRoot, name: 'sandbox-folder' });
    assert.equal(created.result.name, 'sandbox-folder');
    assert.equal(existsSync(created.result.createdPath), true);
    const afterList = await ipcOk<{ entries: Array<{ name: string }> }>(baseUrl, 'workspace:listDir', { dirPath: tempRoot });
    assert.ok(afterList.result.entries.some((e) => e.name === 'sandbox-folder'));
    for (const badName of ['../escape', 'nested/sub']) {
      const bad = await postIpc(baseUrl, 'workspace:createDir', { parentPath: tempRoot, name: badName });
      assert.equal(bad.status, 400);
      assert.equal(bad.body.ok, false);
    }
  });

  it('3. runs Impromptu chat SSE stream, archives/restores, and promotes to project DAG', async () => {
    const created = await ipcOk<{ conversation: { id: string; title: string } }>(baseUrl, 'impromptu:create', { title: 'OAuth Design', provider: 'gemini', modelId: 'gemini-2.5-pro' });
    const convId = created.result.conversation.id;
    assert.ok((await ipcOk<{ active: Array<{ id: string }> }>(baseUrl, 'impromptu:list')).result.active.some((c) => c.id === convId));

    const started = await ipcOk<{ status: string; runId?: string }>(baseUrl, 'orchestrator:startTurn', { mode: 'impromptu', conversationId: convId, prompt: 'Outline OAuth design steps', confidencePct: 97 });
    assert.equal(started.result.status, 'STARTED');
    assert.ok(started.result.runId);
    const frames = await readSseEvents(baseUrl, started.result.runId!);
    for (const ev of ['turn_started', 'assistant_delta', 'turn_completed']) assert.ok(frames.some((f) => f.event === ev), `Missing SSE event ${ev}`);

    const tx = await ipcOk<{ transcript: Array<{ role: string; content: string; events?: unknown[] }> }>(baseUrl, 'impromptu:getTranscript', { conversationId: convId });
    assert.ok(tx.result.transcript.length >= 2);
    assert.ok((tx.result.transcript.find((t) => t.role === 'assistant')?.events?.length ?? 0) > 0);

    await ipcOk(baseUrl, 'impromptu:setArchived', { conversationId: convId, archived: true });
    assert.ok((await ipcOk<{ archived: Array<{ id: string }> }>(baseUrl, 'impromptu:list', { includeArchived: true })).result.archived.some((c) => c.id === convId));
    await ipcOk(baseUrl, 'impromptu:setArchived', { conversationId: convId, archived: false });

    const promo = await ipcOk<{ workspace: { workspaceDir: string }; nodeId: string; migratedTurns: number }>(baseUrl, 'impromptu:promoteToProject', {
      conversationId: convId, mode: 'NEW', path: promoteParent, name: 'oauth-project', initGit: false, nodeTitle: 'OAuth Epic',
    });
    assert.ok(promo.result.migratedTurns >= 2);
    promotedNodeId = promo.result.nodeId;
    promotedDir = promo.result.workspace.workspaceDir;
    assert.equal(existsSync(join(promotedDir, '.matrix', 'matrix.db')), true);
    const nodeTx = await ipcOk<{ transcript: Array<{ content: string }> }>(baseUrl, 'orchestrator:getNodeTranscript', { nodeId: promotedNodeId });
    assert.ok(nodeTx.result.transcript.length >= 2);
  });

  it('4. persists/resets canvas node coordinates and updates automations', async () => {
    const saved = await ipcOk<{ savedCount: number; positions: Record<string, { x: number; y: number }> }>(baseUrl, 'conversation:saveLayout', { positions: { [promotedNodeId]: { x: 420, y: 260 } } });
    assert.equal(saved.result.savedCount, 1);
    const g1 = await ipcOk<{ nodes: Array<{ id: string; position: { x: number; y: number } }> }>(baseUrl, 'dag:getWorkspaceGraph', {});
    assert.deepEqual(g1.result.nodes.find((n) => n.id === promotedNodeId)?.position, { x: 420, y: 260 });
    const reset = await ipcOk<{ savedCount: number }>(baseUrl, 'conversation:saveLayout', { positions: {}, reset: true });
    assert.equal(reset.result.savedCount, 0);

    const createdAuto = await ipcOk<{ id: string; title: string }>(baseUrl, 'automation:create', {
      title: 'Initial Auto', kind: 'SUB_AGENT', description: 'Checks code', commandOrPrompt: 'Inspect changes', role: 'reviewer', provider: 'gemini', modelId: 'gemini-2.5-pro',
    });
    await ipcOk(baseUrl, 'automation:update', { id: createdAuto.result.id, title: 'Refined Auto', description: 'Deep check' });
    assert.equal((await ipcOk<Array<{ id: string; title: string }>>(baseUrl, 'automation:list')).result.find((a) => a.id === createdAuto.result.id)?.title, 'Refined Auto');
  });

  it('5. streams project node turns via SSE, supports abort, and persists transcripts', async () => {
    const turn = await ipcOk<{ status: string; runId?: string }>(baseUrl, 'orchestrator:startTurn', { mode: 'project', nodeId: promotedNodeId, prompt: 'Verify project SSE persistence', confidencePct: 98 });
    assert.equal(turn.result.status, 'STARTED');
    const frames = await readSseEvents(baseUrl, turn.result.runId!);
    for (const ev of ['turn_started', 'assistant_delta', 'turn_completed']) assert.ok(frames.some((f) => f.event === ev), `Missing project SSE event ${ev}`);
    const tx = await ipcOk<{ transcript: Array<{ content: string }> }>(baseUrl, 'orchestrator:getNodeTranscript', { nodeId: promotedNodeId });
    assert.ok(tx.result.transcript.some((t) => t.content.includes('Verify project SSE persistence')));

    const abortTurn = await ipcOk<{ status: string; runId?: string }>(baseUrl, 'orchestrator:startTurn', { mode: 'project', nodeId: promotedNodeId, prompt: 'Turn for abort test', confidencePct: 98 });
    const abortRes = await fetch(`${baseUrl}/api/turns/${encodeURIComponent(abortTurn.result.runId!)}/abort`, { method: 'POST', headers: { Origin: baseUrl, Authorization: `Bearer ${server!.getAuthToken()}` } });
    assert.equal(abortRes.status, 200);
    const abortBody = (await abortRes.json()) as { ok: boolean; runId: string };
    assert.equal(abortBody.ok, true);
    const endFrames = await readSseEvents(baseUrl, abortTurn.result.runId!);
    assert.ok(endFrames.some((f) => f.event === 'turn_aborted' || f.event === 'turn_completed'));
    assert.equal((await fetch(`${baseUrl}/api/health`)).status, 200);
  });

  it('6. performs MCP upsert/probe/pinning/delete and Skill CRUD with traversal guard', async () => {
    await ipcOk(baseUrl, 'mcp:upsertServer', {
      scope: 'workspace', serverId: 'e2e-pin-srv', transport: 'streamable-http', mode: 'eager',
      url: 'http://127.0.0.1:1/unreachable-mcp', manualTools: [{ name: 'ping_tool', description: 'Ping' }],
    });
    const probe = await ipcOk<{ serverId: string; ok: boolean; source: string; pinnedTools: Array<{ name: string; pinnedHash: string }> }>(baseUrl, 'mcp:probeTools', { serverId: 'e2e-pin-srv', scope: 'workspace' });
    assert.equal(probe.result.serverId, 'e2e-pin-srv');
    assert.equal(probe.result.source, 'fallback');
    assert.match(probe.result.pinnedTools[0]?.pinnedHash ?? '', /^[a-f0-9]{64}$/);
    assert.equal((await ipcOk<{ deleted: boolean }>(baseUrl, 'mcp:deleteServer', { serverId: 'e2e-pin-srv', scope: 'workspace' })).result.deleted, true);

    const skill = await ipcOk<{ name: string; skillPath: string }>(baseUrl, 'skills:upsert', {
      scope: 'workspace', slug: 'e2e-skill', name: 'E2E Skill', description: 'Skill CRUD check', body: '# Guide\n- Verify CRUD',
    });
    const readBack = await ipcOk<{ name: string; body: string; editable: boolean }>(baseUrl, 'skills:read', { skillPath: skill.result.skillPath });
    assert.equal(readBack.result.name, 'E2E Skill');
    assert.equal(readBack.result.editable, true);
    assert.match(readBack.result.body, /Verify CRUD/);
    assert.equal((await postIpc(baseUrl, 'skills:upsert', { scope: 'workspace', slug: '../../bad', description: 'x', body: 'y' })).status, 400);
    assert.equal((await ipcOk<{ deleted: boolean }>(baseUrl, 'skills:delete', { scope: 'workspace', slug: 'e2e-skill' })).result.deleted, true);
  });

  it('7. searches dual-scope .ag-memory-mcp stores, lists safe models, and windows FinOps', async () => {
    seedAgMemoryFixtures(agMemDir, promotedDir);
    const mem = await ipcOk<{ projectInitialized: boolean; globalAvailable: boolean; projectNodes: Array<{ category: string }>; globalNodes: Array<{ id: string }>; deadEnds: Array<{ id: string }> }>(baseUrl, 'memory:searchAll', { scope: 'all' });
    assert.equal(mem.result.projectInitialized, true);
    assert.equal(mem.result.globalAvailable, true);
    const cats = new Set(mem.result.projectNodes.map((n) => n.category));
    for (const c of ['architecture', 'decision', 'session']) assert.ok(cats.has(c), `Missing project memory category ${c}`);
    assert.ok(mem.result.globalNodes.some((g) => g.id === 'glob-pat-1'));
    assert.ok(mem.result.deadEnds.some((d) => d.id === 'de-e2e-1'));

    const models = await ipcOk<{ models: Array<{ provider: string; modelId: string }>; defaultProvider: string; defaultModelId: string }>(baseUrl, 'vault:listAvailableModels');
    assert.ok(models.result.models.length > 0);
    assert.equal(models.raw.includes('encryptedKey'), false);
    assert.equal(models.raw.includes('plaintextKey'), false);

    const today = new Date().toISOString().slice(0, 10);
    const fToday = await ipcOk<{ timeframe?: string; totals: { monthlySpendUsd: number }; keyCards: unknown[] }>(baseUrl, 'dashboard:getFinOpsSummary', { dateDay: today, dateMonth: today.slice(0, 7), timeframe: 'today' });
    const fAll = await ipcOk<{ timeframe?: string; totals: { monthlySpendUsd: number }; keyCards: unknown[] }>(baseUrl, 'dashboard:getFinOpsSummary', { dateDay: today, dateMonth: today.slice(0, 7), timeframe: 'all' });
    assert.equal(fToday.result.timeframe, 'today');
    assert.equal(fAll.result.timeframe, 'all');
    assert.equal(typeof fToday.result.totals.monthlySpendUsd, 'number');
    assert.ok(Array.isArray(fToday.result.keyCards) && Array.isArray(fAll.result.keyCards));
  });
});
