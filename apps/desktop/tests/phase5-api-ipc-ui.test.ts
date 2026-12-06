/**
 * @fileoverview Tests for Phase 5 Task 9: IPC handlers for API tokens, webhooks, and endpoints.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { bootstrapWorkspaceControlPlane } from '../src/server/workspace/workspace-bootstrap.ts';

test('API IPC handlers manage tokens, webhooks, and endpoint metadata', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-p5-ipc-'));
  const wsDir = join(dir, 'ws-ipc');
  const plane = await bootstrapWorkspaceControlPlane({
    workspaceDir: wsDir,
    globalDbPath: join(dir, 'global.db'),
    masterPassphrase: 'test-passphrase-123',
    enableLiveHardware: false,
  });

  try {
    const createdTok = await plane.router.handle('apiTokens:create', { name: 'ui-tok', scopes: ['workspaces:read', 'proxy:invoke'] });
    assert.ok(createdTok.plaintextToken.startsWith('mtx_tok_'));

    const listedTok = await plane.router.handle('apiTokens:list', undefined);
    assert.equal(listedTok.tokens.length, 1);

    const revRes = await plane.router.handle('apiTokens:revoke', { tokenId: createdTok.record.id });
    assert.equal(revRes.revoked, true);

    const createdWh = await plane.router.handle('webhooks:create', {
      name: 'ui-hook',
      direction: 'outbound',
      targetUrl: 'http://127.0.0.1:9999/hook',
      topics: ['task.*'],
    });
    assert.ok(createdWh.plaintextSecret.startsWith('whsec_'));

    const listedWh = await plane.router.handle('webhooks:list', undefined);
    assert.equal(listedWh.webhooks.length, 1);

    const delWh = await plane.router.handle('webhooks:delete', { hookId: createdWh.record.id });
    assert.equal(delWh.deleted, true);

    const ep = await plane.router.handle('api:getEndpoints', undefined);
    assert.ok(ep.mcpUrl.endsWith('/api/v1/mcp'));
    assert.equal(ep.daemonProxyEnabled, false);
  } finally {
    plane.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
