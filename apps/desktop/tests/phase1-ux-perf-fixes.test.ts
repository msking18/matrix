import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlPlaneServer } from '../src/server/http/control-plane-server.ts';
import { buildWindowUrl } from '../src/main/window-manager.mjs';
import { collectRegisteredProjectUsage } from '../src/server/workspace/project-usage-rollup.helper.ts';

test('buildWindowUrl encodes popout=1 cleanly without token leakage', () => {
  const url = buildWindowUrl('http://127.0.0.1:4173', { workspaceId: 'ws-pop', view: 'dag', popout: true });
  assert.equal(url, 'http://127.0.0.1:4173/?workspaceId=ws-pop&view=dag&popout=1');
  assert.equal(url.includes('token'), false);
});

test('workspace:openPooled returns context inline and workspace:closePooled removes workspace', async () => {
  const root = mkdtempSync(join(tmpdir(), 'matrix-ux-fix-'));
  const dirA = join(root, 'proj-a'), dirB = join(root, 'proj-b');
  mkdirSync(dirA); mkdirSync(dirB);
  const srv = new ControlPlaneServer({ workspaceDir: dirA, globalDbPath: join(root, 'global.db'), port: 0, authToken: 'ux-tok' });
  try {
    const addr = await srv.start();
    const ipc = async (channel: string, payload: Record<string, unknown>) => {
      const res = await fetch(`${addr.url}/api/ipc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ux-tok' },
        body: JSON.stringify({ channel, payload }),
      });
      assert.equal(res.status, 200);
      return ((await res.json()) as { ok: boolean; result: Record<string, unknown> }).result;
    };

    const openedB = await ipc('workspace:openPooled', { workspaceDir: dirB }) as {
      workspaceId: string; context?: { workspaceDir: string; vcsKind: string }; workspaces: Array<{ workspaceId: string }>;
    };
    assert.equal(openedB.context?.workspaceDir, dirB);
    assert.equal(openedB.workspaces.length, 2);

    const closedB = await ipc('workspace:closePooled', { workspaceId: openedB.workspaceId }) as {
      closed: boolean; workspaces: Array<{ workspaceId: string }>;
    };
    assert.equal(closedB.closed, true);
    assert.equal(closedB.workspaces.length, 1);
  } finally {
    await srv.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('collectRegisteredProjectUsage reuses open pooled usageRows without opening SQLite', () => {
  const groups = collectRegisteredProjectUsage(
    { projectId: 'p1', workspaceDir: '/tmp/a', usageRows: [] },
    [
      { workspaceDir: '/tmp/a', workspaceName: 'A' },
      { workspaceDir: '/tmp/b', workspaceName: 'B' },
    ],
    [{
      projectId: 'p2',
      workspaceDir: '/tmp/b',
      usageRows: [{
        id: 'u1', timestamp: '2026-12-01T00:00:00Z', dateDay: '2026-12-01', dateMonth: '2026-12',
        projectId: 'p2', conversationNodeId: 'n1', apiKeyId: null, provider: 'gemini',
        requestedModelId: 'gemini-2.5-pro', modelId: 'gemini-2.5-pro', upstreamProvider: null,
        providerGenerationId: null, wasModelSwapped: false, role: 'coder',
        inputTokens: 10, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0,
        reasoningTokens: 0, totalTokens: 15, inputCostUsd: 0.01, outputCostUsd: 0.01,
        costUsd: 0.02, latencyMs: 100, wasDeadEnd: false,
      }],
    }],
  );
  assert.equal(groups.length, 2);
  assert.equal(groups[1]?.projectId, 'p2');
  assert.equal(groups[1]?.usageRows[0]?.costUsd, 0.02);
});
