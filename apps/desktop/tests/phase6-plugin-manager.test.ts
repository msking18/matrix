/**
 * @fileoverview Tests for Phase 6 Task 2: PluginManagerService, installer, tamper detection, and legacy importer.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PluginManagerService } from '../src/server/plugins/plugin-manager-service.ts';
import { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';

test('PluginManagerService handles install, approval gate, tamper detection, disable, uninstall, and legacy import', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-p6-mgr-'));
  const homeDir = join(dir, 'home');
  const srcDir = join(dir, 'src-plugin');
  mkdirSync(join(srcDir, 'skills', 'demo'), { recursive: true });
  writeFileSync(join(srcDir, 'skills', 'demo', 'SKILL.md'), '---\nname: demo-skill\ndescription: Demo\n---\n# Demo\n', 'utf8');
  writeFileSync(
    join(srcDir, 'matrix-plugin.json'),
    JSON.stringify({
      id: 'demo-bundle',
      name: 'Demo Bundle',
      version: '1.0.0',
      tier: 1,
      permissions: ['workspaces:read'],
      contributes: { skills: ['skills/demo/SKILL.md'] },
    }),
    'utf8',
  );

  const reg = new GlobalRegistryService({ globalDbPath: join(dir, 'global.db'), masterPassphrase: 'test-passphrase-123' });
  const mgr = new PluginManagerService({ pluginsStore: reg.plugins, homeDir, globalPluginsDir: join(homeDir, '.matrix', 'plugins') });

  try {
    // 1. Install starts PENDING_APPROVAL and contributes nothing yet
    const installed = await mgr.installPlugin({ source: srcDir, scope: 'global' });
    assert.equal(installed.status, 'PENDING_APPROVAL');
    assert.equal(installed.enabled, false);
    assert.equal(mgr.collectTier1Contributions().skills.length, 0);

    // 2. Approve & enable -> ACTIVE and contributes skill
    const active = mgr.approveAndEnable(installed.key);
    assert.equal(active.status, 'ACTIVE');
    assert.equal(active.enabled, true);
    assert.equal(mgr.collectTier1Contributions().skills.length, 1);

    // 3. Modify manifest on disk -> TAMPERED & contributions blocked
    writeFileSync(
      join(installed.installDir, 'matrix-plugin.json'),
      JSON.stringify({
        id: 'demo-bundle',
        name: 'Tampered Bundle',
        version: '1.0.0',
        tier: 1,
        permissions: ['workspaces:read'],
        contributes: { skills: ['skills/demo/SKILL.md'] },
      }),
      'utf8',
    );
    const tampered = mgr.listPlugins().find((p) => p.key === installed.key)!;
    assert.equal(tampered.status, 'TAMPERED');
    assert.equal(tampered.enabled, false);
    assert.equal(mgr.collectTier1Contributions().skills.length, 0);

    // 4. Disable & uninstall
    mgr.approveAndEnable(installed.key);
    const disabled = mgr.disablePlugin(installed.key);
    assert.equal(disabled.status, 'DISABLED');
    assert.equal(mgr.uninstallPlugin(installed.key).removed, true);
    assert.equal(mgr.listPlugins().length, 0);

    // 5. Legacy Antigravity importer
    const legacySkillDir = join(homeDir, '.gemini', 'config', 'plugins', 'my-legacy', 'skills', 'foo');
    mkdirSync(legacySkillDir, { recursive: true });
    writeFileSync(join(legacySkillDir, 'SKILL.md'), '---\nname: foo\ndescription: Foo\n---\n', 'utf8');
    writeFileSync(join(homeDir, '.gemini', 'config', 'plugins', 'my-legacy', '.mcp.json'), JSON.stringify({ mcpServers: { demo: { command: 'node', args: ['-v'] } } }), 'utf8');
    const imp = mgr.importLegacyPlugins();
    assert.equal(imp.imported.length, 1);
    assert.equal(imp.imported[0].id, 'legacy-my-legacy');
    assert.equal(imp.imported[0].mcpCount, 1);
    assert.deepEqual(imp.imported[0].mcpServerNames, ['demo']);
    assert.equal(mgr.listPlugins()[0].status, 'PENDING_APPROVAL');
  } finally {
    reg.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
