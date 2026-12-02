/**
 * @fileoverview Integration tests for Bearer/cookie daemon auth, `/api/events` SSE,
 * pooled multi-workspace explicit `workspaceId` IPC routing, and worktree IPC channels.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlPlaneServer } from '../src/server/http/control-plane-server.ts';

async function postIpc<T = unknown>(
  url: string,
  channel: string,
  payload: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: { ok: boolean; result?: T; error?: string } }> {
  const res = await fetch(`${url}/api/ipc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ channel, payload }),
  });
  return { status: res.status, body: (await res.json()) as { ok: boolean; result?: T; error?: string } };
}

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@matrix.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Matrix Test'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), 'init\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

test('ControlPlaneServer rejects unauthenticated Origin-less requests with 401 and supports Bearer + HttpOnly cookie', async () => {
  const root = mkdtempSync(join(tmpdir(), 'matrix-auth-'));
  const dirA = join(root, 'a'), dirB = join(root, 'b');
  mkdirSync(dirA); mkdirSync(dirB);
  const srv = new ControlPlaneServer({ workspaceDir: dirA, globalDbPath: join(root, 'global.db'), port: 0, authToken: 'test-secret-123', enableLiveHardware: false });
  try {
    const addr = await srv.start();
    assert.equal(srv.getAuthToken(), 'test-secret-123');
    const health = await fetch(`${addr.url}/api/health`);
    assert.equal(health.status, 200);
    const healthJson = (await health.json()) as Record<string, unknown>;
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.pid, process.pid);
    assert.equal(JSON.stringify(healthJson).includes('test-secret-123'), false);

    for (const [path, method] of [
      ['/api/ipc', 'POST'],
      ['/api/turns/r1/stream', 'GET'],
      ['/api/turns/r1/abort', 'POST'],
      ['/api/nodes/n1/events', 'GET'],
      ['/api/events', 'GET'],
      ['/api/attachments?scope=project&id=n1&file=a.png', 'GET'],
      ['/api/provenance/treemap', 'GET'],
      ['/api/provenance/blame', 'GET'],
    ] as const) {
      const r = await fetch(`${addr.url}${path}`, { method });
      assert.equal(r.status, 401, `Expected 401 for unauthenticated ${method} ${path}`);
    }

    const rootRes = await fetch(`${addr.url}/`);
    assert.equal(rootRes.status, 200);
    const setCookie = rootRes.headers.get('set-cookie') ?? '';
    assert.equal(setCookie.includes('test-secret-123'), false, 'GET / must not set unauthenticated sessionToken cookie');
    const cookieAuthed = await postIpc<{ workspaces: unknown[] }>(addr.url, 'workspace:listOpen', {}, { Cookie: 'matrix_session=test-secret-123' });
    assert.equal(cookieAuthed.status, 200);
    assert.equal(cookieAuthed.body.result?.workspaces.length, 1);

    const openB = await postIpc<{ workspaceId: string }>(addr.url, 'workspace:openPooled', { workspaceDir: dirB }, { Authorization: 'Bearer test-secret-123' });
    assert.equal(openB.status, 200);
    assert.ok(openB.body.result?.workspaceId);

    const listBody = await postIpc<{ workspaces: Array<{ workspaceId: string; workspaceDir: string }> }>(addr.url, 'workspace:listOpen', {}, { Authorization: 'Bearer test-secret-123' });
    assert.equal(listBody.status, 200);
    assert.equal(listBody.body.result?.workspaces.length, 2);
  } finally { await srv.stop(); rmSync(root, { recursive: true, force: true }); }
});

test('ControlPlaneServer routes explicit workspaceId IPC concurrently and streams filtered /api/events SSE', async () => {
  const root = mkdtempSync(join(tmpdir(), 'matrix-pool-ipc-'));
  const dirA = join(root, 'proj-a'), dirB = join(root, 'proj-b');
  mkdirSync(dirA); mkdirSync(dirB);
  const srv = new ControlPlaneServer({ workspaceDir: dirA, globalDbPath: join(root, 'global.db'), port: 0, enableLiveHardware: false });
  try {
    const addr = await srv.start();
    const auth = { Authorization: `Bearer ${srv.getAuthToken()}` };
    const openA = await postIpc<{ workspaceId: string }>(addr.url, 'workspace:openPooled', { workspaceDir: dirA }, auth);
    const openB = await postIpc<{ workspaceId: string }>(addr.url, 'workspace:openPooled', { workspaceDir: dirB }, auth);
    const idA = openA.body.result!.workspaceId;
    const idB = openB.body.result!.workspaceId;
    assert.notEqual(idA, idB);

    const createdA = await postIpc<{ node: { id: string } }>(addr.url, 'conversation:createNode', { workspaceId: idA, title: 'Only In A', phase: 'DESIGN' }, auth);
    assert.equal(createdA.status, 200);
    const graphA = await postIpc<{ nodes: Array<{ id: string }> }>(addr.url, 'dag:getWorkspaceGraph', { workspaceId: idA }, auth);
    const graphB = await postIpc<{ nodes: Array<{ id: string }> }>(addr.url, 'dag:getWorkspaceGraph', { workspaceId: idB }, auth);
    assert.equal(graphA.body.result?.nodes.some((n) => n.id === createdA.body.result!.node.id), true);
    assert.equal(graphB.body.result?.nodes.some((n) => n.id === createdA.body.result!.node.id), false);

    const unknownWs = await postIpc(addr.url, 'dag:getWorkspaceGraph', { workspaceId: 'ws-unknown-999' }, auth);
    assert.equal(unknownWs.status, 400);
    assert.equal(unknownWs.body.ok, false);
    assert.match(unknownWs.body.error ?? '', /Unknown workspaceId/);

    const plane = srv.getControlPlane()!;
    const pendingReq = plane.approvalBroker.requestApproval({
      workspaceId: idA, runId: 'run-a', nodeId: createdA.body.result!.node.id,
      capability: 'fileWrite', toolName: 'edit_file', targetPreview: 'a.ts', interactive: true,
    });
    const pendingRes = await postIpc<{ approvals: Array<{ approvalId: string; workspaceId?: string }> }>(addr.url, 'approvals:listPending', { workspaceId: idA }, auth);
    assert.equal(pendingRes.body.result?.approvals.length, 1);
    assert.equal(pendingRes.body.result?.approvals[0]?.approvalId, pendingReq.approval.approvalId);

    const actRes = await postIpc<{ workspaces: Array<{ workspaceId: string }>; pendingApprovals: unknown[] }>(addr.url, 'workspace:getActivity', { workspaceId: idA }, auth);
    assert.equal(actRes.body.result?.workspaces.length, 1);
    assert.equal(actRes.body.result?.pendingApprovals.length, 1);
    plane.approvalBroker.rejectAll();

    const ac = new AbortController();
    const sseRes = await fetch(`${addr.url}/api/events?topics=approval.*`, { headers: auth, signal: ac.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const firstChunk = await reader.read();
    buf += decoder.decode(firstChunk.value, { stream: true });
    assert.match(buf, /: connected/);

    plane.eventBus.publish({ topic: 'turn.started', source: 'test', workspaceId: idA, payload: { ignore: true } });
    plane.eventBus.publish({ topic: 'approval.required', source: 'test', workspaceId: idA, payload: { marker: 'hit' } });
    const deadline = Date.now() + 2000;
    while (!buf.includes('approval.required') && Date.now() < deadline) {
      const next = await reader.read();
      if (next.done) break;
      buf += decoder.decode(next.value, { stream: true });
    }
    ac.abort();
    assert.equal(buf.includes('approval.required'), true);
    assert.equal(buf.includes('turn.started'), false);
  } finally { await srv.stop(); rmSync(root, { recursive: true, force: true }); }
});

test('ControlPlaneServer exposes worktree:create, worktree:diff, worktree:merge, and worktree:remove IPC', async () => {
  const root = mkdtempSync(join(tmpdir(), 'matrix-wt-ipc-'));
  const repo = join(root, 'repo');
  initGitRepo(repo);
  const srv = new ControlPlaneServer({ workspaceDir: repo, globalDbPath: join(root, 'global.db'), port: 0, enableLiveHardware: false });
  try {
    const addr = await srv.start();
    const auth = { Authorization: `Bearer ${srv.getAuthToken()}` };
    const wt = await postIpc<{ nodeId: string; worktreePath: string; branch: string }>(addr.url, 'worktree:create', { nodeId: 'node-wt-1' }, auth);
    assert.equal(wt.status, 200);
    assert.equal(existsSync(wt.body.result!.worktreePath), true);

    writeFileSync(join(wt.body.result!.worktreePath, 'feature.txt'), 'hello worktree\n', 'utf8');
    const diff = await postIpc<{ files: string[]; diffText: string }>(addr.url, 'worktree:diff', { nodeId: 'node-wt-1' }, auth);
    assert.equal(diff.status, 200);
    assert.ok(diff.body.result?.files.includes('feature.txt'));
    assert.match(diff.body.result?.diffText ?? '', /hello worktree/);

    const merge = await postIpc<{ merged: boolean }>(addr.url, 'worktree:merge', { nodeId: 'node-wt-1' }, auth);
    assert.equal(merge.status, 200);
    assert.equal(merge.body.result?.merged, true);
    assert.equal(readFileSync(join(repo, 'feature.txt'), 'utf8').replace(/\r\n/g, '\n'), 'hello worktree\n');

    const rem = await postIpc<{ removed: boolean }>(addr.url, 'worktree:remove', { nodeId: 'node-wt-1' }, auth);
    assert.equal(rem.status, 200);
    assert.equal(rem.body.result?.removed, true);
    assert.equal(existsSync(wt.body.result!.worktreePath), false);
  } finally { await srv.stop(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});
