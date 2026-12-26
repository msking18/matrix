/**
 * @fileoverview E2E tests for Freeform Project Conversation Graph, Visual Group Clusters,
 * Ephemeral (Temporary) Memory-Bypassed Nodes, Hybrid Sub-Agent/Macro Automations, and Project Launchpad (`ADR D13`).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlPlaneServer } from '../../apps/desktop/src/server/http/control-plane-server.ts';

const AUTH = new Map<string, string>();
async function ipcOk<T>(baseUrl: string, channel: string, payload?: unknown): Promise<T> {
  const token = AUTH.get(baseUrl);
  const res = await fetch(`${baseUrl}/api/ipc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ channel, payload }),
  });
  const body = (await res.json()) as { ok: boolean; result?: T; error?: string };
  assert.equal(res.status, 200, `${channel} failed: ${JSON.stringify(body)}`);
  assert.equal(body.ok, true, `${channel} ok!==true: ${JSON.stringify(body)}`);
  return body.result as T;
}

describe('Project Conversation Graph, Ephemeral Nodes, Automations & Launchpad E2E', () => {
  let workspaceDir = '';
  let extraProjectParent = '';
  let server: ControlPlaneServer | null = null;
  let baseUrl = '';

  before(async () => {
    workspaceDir = mkdtempSync(join(tmpdir(), 'matrix-adr13-e2e-'));
    extraProjectParent = mkdtempSync(join(tmpdir(), 'matrix-proj-e2e-'));
    server = new ControlPlaneServer({ host: '127.0.0.1', port: 0, workspaceDir, enableLiveHardware: false, seedDemo: true, agMemoryDataDir: join(workspaceDir, '.matrix', 'ag-memory') });
    baseUrl = (await server.start()).url;
    AUTH.set(baseUrl, server.getAuthToken());
  });

  after(async () => {
    try { await server?.stop(); } finally {
      if (workspaceDir) rmSync(workspaceDir, { recursive: true, force: true });
      if (extraProjectParent) rmSync(extraProjectParent, { recursive: true, force: true });
    }
  });

  it('supports conversation node lifecycle, manual handoff linking, grouping, and temporary node purge', async () => {
    const grp = await ipcOk<{ id: string; name: string; color: string }>(baseUrl, 'conversation:upsertGroup', { name: 'Billing & Auth Cluster', color: 'violet' });
    assert.ok(grp.id && grp.name === 'Billing & Auth Cluster');

    const designNode = await ipcOk<{ node: { id: string; title: string }; overlay: { phase: string; isTemporary: boolean } }>(
      baseUrl,
      'conversation:createNode',
      { title: 'Architecture & API Design', phase: 'DESIGN', groupId: grp.id, provider: 'gemini', modelId: 'gemini-2.5-pro' },
    );
    assert.equal(designNode.overlay.phase, 'DESIGN');
    assert.equal(designNode.overlay.isTemporary, false);

    const execNode = await ipcOk<{ node: { id: string } }>(
      baseUrl,
      'conversation:createNode',
      { title: 'Multi-Feature Sprint Exec', phase: 'EXECUTE', groupId: grp.id, provider: 'anthropic', modelId: 'claude-sonnet-4-5' },
    );
    const linked = await ipcOk<{ edge: { id: string }; handoffMarkdown: string }>(
      baseUrl,
      'conversation:linkNodes',
      { sourceNodeId: designNode.node.id, targetNodeId: execNode.node.id, reason: 'Design -> Execution handoff' },
    );
    assert.ok(linked.edge.id);
    assert.match(linked.handoffMarkdown, /<MATRIX_COGNITIVE_HANDOFF>/);

    const updated = await ipcOk<{ title?: string; overlay: { phase: string } }>(
      baseUrl,
      'conversation:updateNode',
      { nodeId: execNode.node.id, title: 'Renamed Execution Thread', phase: 'REVIEW', groupId: grp.id },
    );
    assert.equal(updated.title, 'Renamed Execution Thread');
    assert.equal(updated.overlay.phase, 'REVIEW');

    const tempNode = await ipcOk<{ node: { id: string }; overlay: { isTemporary: boolean } }>(
      baseUrl,
      'conversation:createNode',
      { title: 'Ephemeral Scratchpad', phase: 'DESIGN', isTemporary: true },
    );
    assert.equal(tempNode.overlay.isTemporary, true);

    const tempTurn = await ipcOk<{ status: string; assistantMessage: string }>(
      baseUrl,
      'orchestrator:dispatchTurn',
      { nodeId: tempNode.node.id, prompt: 'Quick scratch calculation', confidencePct: 98 },
    );
    assert.equal(tempTurn.status, 'SUCCESS');
    assert.match(tempTurn.assistantMessage, /TEMP NODE/);

    const graphBefore = await ipcOk<{ nodes: Array<{ id: string; data: { label: string; isTemporary?: boolean; groupName?: string } }>; groups?: unknown[] }>(
      baseUrl,
      'dag:getWorkspaceGraph',
      {},
    );
    assert.ok((graphBefore.groups?.length ?? 0) >= 3);
    assert.ok(graphBefore.nodes.some((n) => n.id === tempNode.node.id && n.data.isTemporary));

    const purged = await ipcOk<{ purgedCount: number; purgedNodeIds: string[] }>(baseUrl, 'conversation:purgeTempNodes', {});
    assert.equal(purged.purgedCount, 1);
    assert.deepEqual(purged.purgedNodeIds, [tempNode.node.id]);

    const graphAfter = await ipcOk<{ nodes: Array<{ id: string }> }>(baseUrl, 'dag:getWorkspaceGraph', {});
    assert.equal(graphAfter.nodes.some((n) => n.id === tempNode.node.id), false);
  });

  it('supports hybrid sub-agent & macro automations reporting back to parent conversation and project launchpad', async () => {
    const initialList = await ipcOk<Array<{ id: string; kind: string }>>(baseUrl, 'automation:list');
    assert.ok(initialList.length >= 4);

    const custom = await ipcOk<{ id: string; title: string; kind: string }>(baseUrl, 'automation:create', {
      title: 'Check Node Runtime',
      kind: 'SUB_AGENT',
      description: 'Spawn sub-agent to verify Node version',
      commandOrPrompt: 'node --version',
    });
    assert.ok(custom.id && custom.kind === 'SUB_AGENT');

    const invoked = await ipcOk<{ status: string; subAgentNodeId?: string; reportSummary: string; transcript: Array<{ content: string }> }>(
      baseUrl,
      'automation:invoke',
      { automationId: custom.id, parentNodeId: 'node-route-2' },
    );
    assert.equal(invoked.status, 'COMPLETED');
    assert.ok(invoked.subAgentNodeId);
    assert.match(invoked.reportSummary, /Sub-Agent Automation Report/);
    assert.ok(invoked.transcript.some((e) => e.content.includes('Sub-Agent Automation Report')));

    const macro = await ipcOk<{ id: string; title: string; kind: string }>(baseUrl, 'automation:create', {
      title: 'Quick Node Version Macro',
      kind: 'MACRO',
      description: 'Read-only macro checking Node version',
      commandOrPrompt: 'node --version',
    });
    assert.ok(macro.id && macro.kind === 'MACRO');

    const slashed = await ipcOk<{ status: string; assistantMessage: string }>(baseUrl, 'orchestrator:dispatchTurn', {
      nodeId: 'node-route-2',
      prompt: `/auto:${macro.id}`,
    });
    assert.equal(slashed.status, 'SUCCESS');
    assert.match(slashed.assistantMessage, /Macro Executed/);

    const newProj = await ipcOk<{ workspaceDir: string; workspaceName: string }>(baseUrl, 'project:openOrCreate', {
      mode: 'NEW',
      path: extraProjectParent,
      name: 'launchpad-demo-app',
      initGit: true,
    });
    assert.equal(newProj.workspaceName, 'launchpad-demo-app');
    assert.equal(existsSync(newProj.workspaceDir), true);

    const remoteDir = join(extraProjectParent, 'cloned-remote-demo');
    const remoteProj = await ipcOk<{ workspaceDir: string; workspaceName: string }>(baseUrl, 'project:openOrCreate', {
      mode: 'REMOTE',
      remoteUrl: 'https://invalid.local/demo/repo.git',
      path: remoteDir,
    });
    assert.equal(remoteProj.workspaceName, 'cloned-remote-demo');
    assert.equal(existsSync(join(remoteDir, '.matrix', 'remote-origin.json')), true);

    const backToOriginal = await ipcOk<{ workspaceDir: string }>(baseUrl, 'project:openOrCreate', {
      mode: 'LOCAL',
      path: workspaceDir,
    });
    assert.equal(existsSync(backToOriginal.workspaceDir), true);
  });
});
