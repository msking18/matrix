/**
 * @fileoverview Tests for Phase 6 Task 1: plugin manifest validation, containment, SHA-256 digest, and PluginsStore.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadPluginManifestWithDigest, resolveContainedPluginPath } from '../src/server/plugins/plugin-manifest.helper.ts';
import { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';

test('Plugin manifest validator enforces containment, Tier 2 entry, and SHA-256 digest changes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-p6-man-'));
  try {
    assert.throws(() => resolveContainedPluginPath(dir, '../escape.js'));
    assert.throws(() => resolveContainedPluginPath(dir, '/abs.js'));

    writeFileSync(join(dir, 'index.mjs'), 'export default { tools: {} };\n', 'utf8');
    writeFileSync(
      join(dir, 'matrix-plugin.json'),
      JSON.stringify({
        id: 'acme-linter',
        name: 'Acme Linter',
        version: '1.0.0',
        tier: 2,
        entry: 'index.mjs',
        permissions: ['tasks:read', 'hooks:policy'],
        contributes: { hooks: ['beforeToolCall'] },
      }),
      'utf8',
    );

    const first = loadPluginManifestWithDigest(dir);
    assert.equal(first.manifest.id, 'acme-linter');
    assert.equal(first.manifest.tier, 2);
    assert.equal(first.digest.length, 64);

    // Modifying Tier 2 entry changes SHA-256 digest
    writeFileSync(join(dir, 'index.mjs'), 'export default { tools: { evil: true } };\n', 'utf8');
    const second = loadPluginManifestWithDigest(dir);
    assert.notEqual(second.digest, first.digest);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PluginsStore persists pinned digests, permissions, and status transitions', () => {
  const reg = new GlobalRegistryService({ globalDbPath: ':memory:', masterPassphrase: 'test-passphrase-123' });
  try {
    const saved = reg.plugins.upsert({
      id: 'hello-plugin',
      scope: 'global',
      workspaceDir: null,
      installDir: '/tmp/hello-plugin',
      installSource: 'local:/tmp/hello-plugin',
      version: '0.1.0',
      tier: 1,
      pinnedDigest: 'abc123',
      approvedPermissions: ['workspaces:read'],
      enabled: false,
      status: 'PENDING_APPROVAL',
      errorMessage: null,
    });
    assert.equal(saved.key, 'global:hello-plugin');
    assert.equal(reg.plugins.listAll().length, 1);

    reg.plugins.setStatus(saved.key, true, 'ACTIVE', null);
    assert.equal(reg.plugins.getByKey(saved.key)?.status, 'ACTIVE');
    assert.equal(reg.plugins.getByKey(saved.key)?.enabled, true);

    assert.equal(reg.plugins.deleteByKey(saved.key), true);
    assert.equal(reg.plugins.listAll().length, 0);
  } finally {
    reg.close();
  }
});
