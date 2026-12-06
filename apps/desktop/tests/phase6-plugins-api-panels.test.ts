/**
 * @fileoverview Tests for Phase 6 Task 6: `/api/v1/plugins*` REST API and sandboxed panel serving.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ControlPlaneServer } from '../src/server/http/control-plane-server.ts';

test('v1/plugins REST routes enforce session auth and serve sandboxed UI panels with strict CSP', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-p6-api-'));
  const wsDir = join(dir, 'ws');
  const pluginsDir = join(dir, 'plugins');
  const srcDir = join(dir, 'panel-plugin');
  mkdirSync(join(srcDir, 'panels'), { recursive: true });
  writeFileSync(join(srcDir, 'panels', 'status.html'), '<!doctype html><html><body><h1>Panel OK</h1></body></html>', 'utf8');
  writeFileSync(
    join(srcDir, 'matrix-plugin.json'),
    JSON.stringify({
      id: 'panel-pack',
      name: 'Panel Pack',
      version: '1.0.0',
      tier: 1,
      permissions: ['ui:panel'],
      contributes: { uiPanels: [{ id: 'status', title: 'Status', htmlPath: 'panels/status.html', slot: 'inspector' }] },
    }),
    'utf8',
  );

  const srv = new ControlPlaneServer({
    workspaceDir: wsDir,
    globalDbPath: join(dir, 'global.db'),
    pluginsGlobalDir: pluginsDir,
    port: 0,
    masterPassphrase: 'test-passphrase-123',
  });

  try {
    const addr = await srv.start();
    const sessionTok = srv.getAuthToken();
    const plane = srv.getControlPlane()!;
    const installed = await plane.pluginManager.installPlugin({ source: srcDir, scope: 'global' });

    // Panel unavailable while PENDING_APPROVAL
    const pendingRes = await fetch(`${addr.url}/api/v1/plugins/panel-pack/panels/status`, {
      headers: { authorization: `Bearer ${sessionTok}` },
    });
    assert.equal(pendingRes.status, 404);

    // Enable via session-only POST /api/v1/plugins/:id/enable
    const enRes = await fetch(`${addr.url}/api/v1/plugins/${encodeURIComponent(installed.key)}/enable`, {
      method: 'POST',
      headers: { authorization: `Bearer ${sessionTok}`, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(enRes.status, 200);

    // Panel serves HTML with strict CSP using ui:panel scoped token
    const panelTok = plane.globalRegistry.apiTokens.createToken({ name: 'panel-ui', scopes: ['ui:panel'] }).plaintextToken;
    const okRes = await fetch(`${addr.url}/api/v1/plugins/panel-pack/panels/status`, {
      headers: { authorization: `Bearer ${panelTok}` },
    });
    assert.equal(okRes.status, 200);
    assert.ok(okRes.headers.get('content-security-policy')?.includes("default-src 'none'"));
    assert.ok((await okRes.text()).includes('Panel OK'));
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
