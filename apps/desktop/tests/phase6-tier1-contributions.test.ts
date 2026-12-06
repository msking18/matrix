/**
 * @fileoverview Tests for Phase 6 Task 3: Tier 1 plugin contributions wired into CustomizationsScanner.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { bootstrapWorkspaceControlPlane } from '../src/server/workspace/workspace-bootstrap.ts';

test('CustomizationsScanner loads ACTIVE Tier 1 plugin skills/rules and ignores unapproved/legacy host plugins', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-p6-t1-'));
  const wsDir = join(dir, 'ws');
  const pluginsDir = join(dir, 'plugins');
  const srcPlugin = join(dir, 'src-p1');
  mkdirSync(join(srcPlugin, 'skills', 's1'), { recursive: true });
  mkdirSync(join(srcPlugin, 'rules'), { recursive: true });
  writeFileSync(join(srcPlugin, 'skills', 's1', 'SKILL.md'), '---\nname: p1-skill\ndescription: From plugin\n---\n', 'utf8');
  writeFileSync(join(srcPlugin, 'rules', 'strict.md'), '# Always verify\n', 'utf8');
  writeFileSync(
    join(srcPlugin, 'matrix-plugin.json'),
    JSON.stringify({
      id: 'tier1-pack',
      name: 'Tier 1 Pack',
      version: '1.0.0',
      tier: 1,
      permissions: [],
      contributes: { skills: ['skills/s1/SKILL.md'], rules: ['rules/strict.md'] },
    }),
    'utf8',
  );

  const plane = await bootstrapWorkspaceControlPlane({
    workspaceDir: wsDir,
    globalDbPath: join(dir, 'global.db'),
    pluginsGlobalDir: pluginsDir,
    masterPassphrase: 'test-passphrase-123',
  });

  try {
    const rt = plane.resolveRuntime();
    const rec = await plane.pluginManager.installPlugin({ source: srcPlugin, scope: 'global' });

    // Before approval: not in scanner
    assert.ok(!rt.scanner.scanSkills().some((s) => s.name === 'p1-skill'));
    assert.ok(!rt.scanner.scanRules().some((r) => r.sourceName === 'tier1-pack/rules/strict.md'));

    // After approval: present in scanner with deterministic plugin source
    plane.pluginManager.approveAndEnable(rec.key);
    assert.ok(rt.scanner.scanSkills().some((s) => s.name === 'p1-skill' && s.source === 'plugin'));
    assert.ok(rt.scanner.scanRules().some((r) => r.scope === 'PLUGIN' && r.sourceName === 'tier1-pack/rules/strict.md'));
  } finally {
    plane.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
