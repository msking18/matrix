/**
 * @fileoverview End-to-end control-plane HTTP/IPC & dark-mode UI asset tests (Phase 9A + Wave 1/2):
 * loopback CSP/static delivery, vault lifecycle, DAG hot-swap/arena, workbench turns, sandbox & memory.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ControlPlaneServer } from '../../apps/desktop/src/server/http/control-plane-server.ts';
import './conversation-graph-automations.e2e.test.ts';

const UI_ASSETS: ReadonlyArray<{ path: string; mime: string }> = [
  { path: '/styles/theme.css', mime: 'text/css' },
  { path: '/styles/components.css', mime: 'text/css' },
  { path: '/styles/workbench.css', mime: 'text/css' },
  { path: '/styles/views.css', mime: 'text/css' },
  { path: '/app-shell.js', mime: 'application/javascript' },
  { path: '/components/llm-switcher.js', mime: 'application/javascript' },
  { path: '/components/workspace-modals.js', mime: 'application/javascript' },
  { path: '/components/dag-graph-modals.js', mime: 'application/javascript' },
  { path: '/components/dag-automations-tab.js', mime: 'application/javascript' },
  { path: '/components/dag-workbench-drawer.js', mime: 'application/javascript' },
  { path: '/components/customizations-tabs.js', mime: 'application/javascript' },
  { path: '/views/launchpad.view.js', mime: 'application/javascript' },
  { path: '/views/dag-canvas.view.js', mime: 'application/javascript' },
  { path: '/views/provenance-blame.view.js', mime: 'application/javascript' },
  { path: '/views/finops-hardware.view.js', mime: 'application/javascript' },
  { path: '/views/vault-mcp.view.js', mime: 'application/javascript' },
];

type IpcEnvelope<T> = { ok: boolean; result?: T; error?: string };

const AUTH = new Map<string, string>();
async function postIpc<T>(baseUrl: string, channel: string, payload?: unknown, origin = baseUrl): Promise<{ status: number; raw: string; body: IpcEnvelope<T> }> {
  const token = AUTH.get(baseUrl);
  const res = await fetch(`${baseUrl}/api/ipc`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ channel, payload }) });
  const raw = await res.text();
  return { status: res.status, raw, body: JSON.parse(raw) as IpcEnvelope<T> };
}

async function ipcOk<T>(baseUrl: string, channel: string, payload?: unknown): Promise<{ raw: string; result: T }> {
  const res = await postIpc<T>(baseUrl, channel, payload);
  assert.equal(res.status, 200, `Expected 200 for ${channel}: ${res.raw}`);
  assert.equal(res.body.ok, true, `Expected ok=true for ${channel}: ${res.raw}`);
  return { raw: res.raw, result: res.body.result as T };
}

describe('ControlPlaneServer & Dark-Mode UI E2E', () => {
  let workspaceDir = '';
  let server: ControlPlaneServer | null = null;
  let baseUrl = '';

  before(async () => {
    workspaceDir = mkdtempSync(join(tmpdir(), 'matrix-cp-e2e-'));
    server = new ControlPlaneServer({ host: '127.0.0.1', port: 0, workspaceDir, enableLiveHardware: false, seedDemo: true, agMemoryDataDir: join(workspaceDir, '.matrix', 'ag-memory') });
    baseUrl = (await server.start()).url;
    AUTH.set(baseUrl, server.getAuthToken());
  });

  after(async () => {
    try { await server?.stop(); } finally { if (workspaceDir) rmSync(workspaceDir, { recursive: true, force: true }); }
  });

  it('Scenario 1: serves dark-mode UI with strict CSP, security headers, and traversal guards', async () => {
    const rootRes = await fetch(`${baseUrl}/`);
    assert.equal(rootRes.status, 200);
    assert.match(rootRes.headers.get('content-security-policy') ?? '', /script-src 'self'/);
    assert.equal(rootRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(rootRes.headers.get('x-frame-options'), 'DENY');
    const html = await rootRes.text();
    assert.ok(html.includes('app-shell.js') && html.length > 100);
    for (const asset of UI_ASSETS) {
      const res = await fetch(`${baseUrl}${asset.path}`);
      assert.equal(res.status, 200, `Expected 200 for ${asset.path}`);
      assert.ok((res.headers.get('content-type') ?? '').includes(asset.mime), `Expected MIME ${asset.mime} for ${asset.path}`);
      assert.ok((await res.text()).trim().length > 40, `Expected non-empty content for ${asset.path}`);
    }
    assert.equal((await fetch(`${baseUrl}/..%2Fpackage.json`)).status, 403);
    assert.equal((await fetch(`${baseUrl}/views/nonexistent-asset.js`)).status, 404);
  });

  it('Scenario 2: blocks cross-origin IPC and enforces write-only API key vault lifecycle', async () => {
    const evil = await postIpc(baseUrl, 'vault:listMaskedKeys', undefined, 'https://evil.example');
    assert.equal(evil.status, 403);
    assert.equal(evil.body.ok, false);

    const secret = 'sk-live-secret-99887766';
    const stored = await ipcOk<{ id: string; keyHint: string; label: string }>(baseUrl, 'vault:storeKey', { id: 'key-e2e-openai', provider: 'openai', label: 'E2E OpenAI Key', plaintextKey: secret, dailyBudgetUsd: 30, monthlyBudgetUsd: 300 });
    assert.equal(stored.result.id, 'key-e2e-openai');
    assert.ok(stored.result.keyHint.includes('7766'));
    assert.equal(stored.raw.includes(secret), false);
    assert.equal(stored.raw.includes('encryptedKey'), false);

    const listed = await ipcOk<Array<{ id: string; keyHint: string }>>(baseUrl, 'vault:listMaskedKeys');
    assert.ok(listed.result.find((k) => k.id === 'key-e2e-openai'), 'Newly stored masked key must appear in vault:listMaskedKeys');
    assert.equal(listed.raw.includes(secret), false);
    assert.equal(listed.raw.includes('encryptedKey'), false);
    assert.equal(listed.raw.includes('plaintextKey'), false);

    const updated = await ipcOk<{ updated: boolean; id: string; status: string }>(baseUrl, 'vault:updateKey', { id: 'key-e2e-openai', status: 'DISABLED' });
    assert.equal(updated.result.updated, true);
    assert.equal(updated.result.status, 'DISABLED');

    const discovered = await ipcOk<{ models: Array<{ modelId: string }> }>(baseUrl, 'vault:discoverModels', { apiKeyId: 'key-e2e-openai' });
    assert.ok(discovered.result.models.length > 0);
    assert.equal(discovered.raw.includes(secret), false);

    await ipcOk(baseUrl, 'vault:storeKey', { id: 'key-e2e-temp', provider: 'gemini', label: 'Disposable Temp Key', plaintextKey: 'AIza-temp-key-445566' });
    const deleted = await ipcOk<{ deleted: boolean; id: string }>(baseUrl, 'vault:deleteKey', { id: 'key-e2e-temp' });
    assert.equal(deleted.result.deleted, true);
    const afterDel = await ipcOk<Array<{ id: string }>>(baseUrl, 'vault:listMaskedKeys');
    assert.equal(afterDel.result.some((k) => k.id === 'key-e2e-temp'), false);
    assert.equal(afterDel.result.some((k) => k.id === 'key-e2e-openai'), true);
  });

  it('Scenario 3: supports DAG hot-swap, arena fork, FinOps, hardware, and provenance routes', async () => {
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { ok: boolean };
    assert.equal(health.ok, true);

    const graph = await ipcOk<{ projectId: string; nodes: Array<{ id: string }>; edges: unknown[] }>(baseUrl, 'dag:getWorkspaceGraph', {});
    assert.ok(graph.result.nodes.length >= 4 && graph.result.edges.length >= 3);

    const hotSwap = await ipcOk<{ newNodeId: string; handoffMarkdown: string }>(baseUrl, 'dag:hotSwapNodeModel', {
      sourceNodeId: 'node-route-2', nextProvider: 'anthropic', nextModelId: 'claude-sonnet-4-5',
      nextApiKeyId: 'key-anthropic-1', reason: 'E2E failover test', nextMicroTask: 'Verify handoff packet persistence',
    });
    assert.ok(hotSwap.result.newNodeId);
    assert.match(hotSwap.result.handoffMarkdown, /<MATRIX_COGNITIVE_HANDOFF>/);

    const arena = await ipcOk<{ forkedNodeIds: string[] }>(baseUrl, 'dag:forkArena', {
      parentNodeId: 'node-route-2',
      contenders: [{ provider: 'gemini', modelId: 'gemini-2.5-pro', apiKeyId: 'key-gemini-1' }, { provider: 'openai', modelId: 'gpt-4.1', apiKeyId: 'key-e2e-openai' }],
    });
    assert.equal(arena.result.forkedNodeIds.length, 2);

    const now = new Date().toISOString();
    const finops = await ipcOk<{ keyCards: unknown[] }>(baseUrl, 'dashboard:getFinOpsSummary', { dateDay: now.slice(0, 10), dateMonth: now.slice(0, 7) });
    assert.ok(finops.result.keyCards.length >= 3);
    const hw = await ipcOk<{ topBarPillText: string; ramTotalMb: number }>(baseUrl, 'dashboard:getHardwareTelemetry');
    assert.ok(hw.result.topBarPillText.includes('CPU') && hw.result.ramTotalMb > 0);

    const treemapRes = await fetch(`${baseUrl}/api/provenance/treemap`, { headers: { Authorization: `Bearer ${server!.getAuthToken()}` } });
    assert.equal(treemapRes.status, 200);
    const treemap = (await treemapRes.json()) as { modelShares: unknown[]; directories: unknown[] };
    assert.ok(treemap.modelShares.length > 0 && treemap.directories.length > 0);

    const blameRes = await fetch(`${baseUrl}/api/provenance/blame?filePath=src/gateway/router.ts`, { headers: { Authorization: `Bearer ${server!.getAuthToken()}` } });
    assert.equal(blameRes.status, 200);
    const blame = (await blameRes.json()) as { decorations: Array<{ spanId: string | null }>; popovers: Record<string, { modelId: string | null }> };
    assert.ok(blame.decorations.length > 0 && Object.keys(blame.popovers).length > 0);
  });

  it('Scenario 4: supports workspace settings, feature/turn dispatch, sandbox, catalog, dead-end reopen, and blame lines', async () => {
    const ws = await ipcOk<{ workspaceDir: string; vcsKind: string; settings: { maxVramThresholdPct: number } }>(baseUrl, 'workspace:getContext');
    assert.equal(ws.result.workspaceDir, resolve(workspaceDir));
    assert.ok(ws.result.vcsKind.length > 0);
    assert.equal(ws.result.settings.maxVramThresholdPct, 85);

    const saved = await ipcOk<{ maxVramThresholdPct: number }>(baseUrl, 'settings:update', { maxVramThresholdPct: 80 });
    assert.equal(saved.result.maxVramThresholdPct, 80);
    const wsAfter = await ipcOk<{ settings: { maxVramThresholdPct: number } }>(baseUrl, 'workspace:getContext');
    assert.equal(wsAfter.result.settings.maxVramThresholdPct, 80);

    const created = await ipcOk<{ node: { id: string; title: string } }>(baseUrl, 'conversation:createNode', { title: 'E2E Workbench Conversation', phase: 'DESIGN' });
    assert.ok(created.result.node.id);
    const gated = await ipcOk<{ status: string }>(baseUrl, 'orchestrator:dispatchTurn', { nodeId: created.result.node.id, prompt: 'Draft auth plan', confidencePct: 80 });
    assert.equal(gated.result.status, 'CLARIFICATION_REQUIRED');
    const turn = await ipcOk<{ status: string; checkpointId?: string; transcript: unknown[] }>(baseUrl, 'orchestrator:dispatchTurn', { nodeId: created.result.node.id, prompt: 'Implement auth plan', confidencePct: 98 });
    assert.equal(turn.result.status, 'SUCCESS');
    assert.ok(turn.result.checkpointId && turn.result.transcript.length >= 2);

    const blocked = await ipcOk<{ decision: string; executed: boolean }>(baseUrl, 'sandbox:execCommand', { command: 'rm -rf /' });
    assert.equal(blocked.result.decision, 'BLOCK');
    assert.equal(blocked.result.executed, false);
    const allowed = await ipcOk<{ decision: string; executed: boolean }>(baseUrl, 'sandbox:execCommand', { command: 'node --version' });
    assert.equal(allowed.result.decision, 'AUTO_APPROVE');
    assert.equal(allowed.result.executed, true);

    await ipcOk(baseUrl, 'mcp:upsertServer', { scope: 'workspace', serverId: 'e2e-catalog-srv', transport: 'streamable-http', mode: 'lazy', url: 'http://127.0.0.1:1/mcp' });
    const catalog = await ipcOk<{ mcpServers: Array<{ serverId: string }>; memory: { architectureNodes: unknown[]; deadEnds: Array<{ id: string }> } }>(baseUrl, 'customizations:getCatalog');
    assert.ok(catalog.result.mcpServers.some((s) => s.serverId === 'e2e-catalog-srv') && catalog.result.memory.architectureNodes.length > 0 && catalog.result.memory.deadEnds.length > 0);
    await ipcOk(baseUrl, 'mcp:deleteServer', { serverId: 'e2e-catalog-srv', scope: 'workspace' });
    const reopened = await ipcOk<{ reopened: boolean; deadEnd: { status: string } | null }>(baseUrl, 'memory:reopenDeadEnd', { deadEndId: catalog.result.memory.deadEnds[0]!.id, reason: 'E2E revisit dead-end' });
    assert.equal(reopened.result.reopened, true);
    assert.equal(reopened.result.deadEnd?.status, 'REOPENED');

    const blameRes = await fetch(`${baseUrl}/api/provenance/blame?filePath=src/gateway/router.ts`, { headers: { Authorization: `Bearer ${server!.getAuthToken()}` } });
    assert.equal(blameRes.status, 200);
    const blame = (await blameRes.json()) as { lines?: unknown[] };
    assert.ok(Array.isArray(blame.lines) && blame.lines.length >= 42);
  });
});
