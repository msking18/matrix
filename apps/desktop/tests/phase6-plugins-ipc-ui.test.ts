/**
 * @fileoverview Tests for Phase 6 Task 8: plugins IPC handlers (install, approveEnable, disable, panels, uninstall).
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { bootstrapWorkspaceControlPlane } from '../src/server/workspace/workspace-bootstrap.ts';

test('Plugins IPC handlers support install, approveEnable, listPanels, disable, and uninstall', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-p6-ipc-'));
  const wsDir = join(dir, 'ws');
  const pluginsDir = join(dir, 'plugins');
  const srcDir = join(dir, 'ipc-plugin');
  mkdirSync(join(srcDir, 'panels'), { recursive: true });
  writeFileSync(join(srcDir, 'panels', 'view.html'), '<html><body>OK</body></html>', 'utf8');
  writeFileSync(
    join(srcDir, 'matrix-plugin.json'),
    JSON.stringify({
      id: 'ipc-pack',
      name: 'IPC Pack',
      version: '1.0.0',
      tier: 1,
      permissions: ['ui:panel'],
      contributes: { uiPanels: [{ id: 'view', title: 'View', htmlPath: 'panels/view.html', slot: 'sidebar' }] },
    }),
    'utf8',
  );

  const plane = await bootstrapWorkspaceControlPlane({
    workspaceDir: wsDir,
    globalDbPath: join(dir, 'global.db'),
    pluginsGlobalDir: pluginsDir,
    masterPassphrase: 'test-passphrase-123',
    enableLiveHardware: false,
  });

  try {
    const inst = await plane.router.handle('plugins:install', { source: srcDir, scope: 'global' });
    assert.equal(inst.plugin.status, 'PENDING_APPROVAL');
    assert.equal((await plane.router.handle('plugins:listPanels', undefined)).panels.length, 0);

    const enabled = await plane.router.handle('plugins:approveEnable', { pluginKey: inst.plugin.key });
    assert.equal(enabled.plugin.status, 'ACTIVE');
    const panels = (await plane.router.handle('plugins:listPanels', undefined)).panels;
    assert.equal(panels.length, 1);
    assert.equal(panels[0].panelUrl, '/api/v1/plugins/ipc-pack/panels/view');

    const disabled = await plane.router.handle('plugins:disable', { pluginKey: inst.plugin.key });
    assert.equal(disabled.plugin.status, 'DISABLED');

    const removed = await plane.router.handle('plugins:uninstall', { pluginKey: inst.plugin.key });
    assert.equal(removed.removed, true);
  } finally {
    plane.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
