/**
 * @fileoverview Wave 4 tests: Sandbox spawn-spec resolution & tier reporting,
 * and bundled Matrix-specific skills discovery.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { resolveSandboxSpawnSpec } from '../../../packages/sandbox/src/index.ts';
import { CustomizationsScanner } from '../src/server/customizations/customizations-scanner.ts';
import { SkillsManagerService } from '../src/server/customizations/skills-manager-service.ts';
import { BackgroundTaskManager } from '../src/server/turns/runtime/background-task-manager.ts';

describe('Wave 4: Sandbox Overhaul & Matrix Bundled Skills', () => {
  it('resolves docker, bwrap, sandbox-exec, and honest HOST_CLEAN_ENV_AST fallback specs', () => {
    const dockerSpec = resolveSandboxSpawnSpec({
      command: 'npm test',
      cwd: '/repo',
      scratchDir: '/tmp/scratch',
      requestedMode: 'TIER2_CONTAINER',
      allowNetwork: false,
      platform: 'linux',
      capabilities: { platform: 'linux', hasDocker: true, hasPodman: false, hasBwrap: false, bwrapUserNsOk: false, hasSandboxExec: false, hasWslBwrap: false },
    });
    assert.equal(dockerSpec.actualTier, 'TIER2_CONTAINER');
    assert.equal(dockerSpec.file, 'docker');
    assert.equal(dockerSpec.shell, false);
    assert.ok(dockerSpec.args.includes('--network=none'));

    const bwrapSpec = resolveSandboxSpawnSpec({
      command: 'git status',
      cwd: '/repo',
      scratchDir: '/tmp/scratch',
      requestedMode: 'TIER1_KERNEL',
      allowNetwork: false,
      platform: 'linux',
      capabilities: { platform: 'linux', hasDocker: false, hasPodman: false, hasBwrap: true, bwrapUserNsOk: true, hasSandboxExec: false, hasWslBwrap: false },
    });
    assert.equal(bwrapSpec.actualTier, 'TIER1_KERNEL');
    assert.equal(bwrapSpec.file, 'bwrap');
    assert.equal(bwrapSpec.shell, false);

    const macSpec = resolveSandboxSpawnSpec({
      command: 'git status',
      cwd: '/repo',
      scratchDir: '/tmp/scratch',
      requestedMode: 'TIER1_KERNEL',
      allowNetwork: false,
      platform: 'darwin',
      capabilities: { platform: 'darwin', hasDocker: false, hasPodman: false, hasBwrap: false, bwrapUserNsOk: false, hasSandboxExec: true, hasWslBwrap: false },
    });
    assert.equal(macSpec.actualTier, 'TIER1_KERNEL');
    assert.equal(macSpec.file, 'sandbox-exec');
    assert.equal(macSpec.shell, false);

    const winSpec = resolveSandboxSpawnSpec({
      command: 'git status',
      cwd: 'D:\\repo',
      requestedMode: 'TIER1_KERNEL',
      platform: 'win32',
      capabilities: { platform: 'win32', hasDocker: false, hasPodman: false, hasBwrap: false, bwrapUserNsOk: false, hasSandboxExec: false, hasWslBwrap: false },
    });
    assert.equal(winSpec.actualTier, 'HOST_DEGRADED');
    assert.equal(winSpec.shell, true);
    assert.ok(winSpec.fallbackReason);
  });

  it('BackgroundTaskManager.runShellCommand reports actualTier on execution', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mtx-w4-btm-'));
    try {
      const btm = new BackgroundTaskManager();
      const res = await btm.runShellCommand({ command: 'node --version', cwd: dir });
      assert.equal(res.ok, true);
      assert.ok(res.actualTier === 'HOST_DEGRADED' || res.actualTier === 'HOST_CLEAN_ENV_AST' || res.actualTier === 'TIER1_KERNEL' || res.actualTier === 'TIER1_WSL2_BWRAP' || res.actualTier === 'TIER2_CONTAINER');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('discovers all 4 bundled Matrix-specific skills via CustomizationsScanner', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mtx-w4-skills-'));
    try {
      const scanner = new CustomizationsScanner(dir, { homeDir: dir, skillsGlobalDir: join(dir, 'empty-skills') });
      const skillsMgr = new SkillsManagerService(dir, { homeDir: dir, skillsGlobalDir: join(dir, 'empty-skills') });
      const skills = scanner.scanSkills();
      const names = new Set(skills.filter((s) => s.source === 'builtin').map((s) => s.name));
      for (const expected of ['matrix-plugin-dev', 'matrix-automations-macros', 'matrix-rules-authoring', 'matrix-mcp-and-memory']) {
        assert.ok(names.has(expected), `Missing bundled skill: ${expected}`);
        const item = skills.find((s) => s.name === expected)!;
        assert.ok(item && item.description.trim().length > 10);
        assert.ok(item.skillPath.includes('.matrix'));
        const loaded = skillsMgr.readSkill({ skillPath: item.skillPath });
        assert.equal(loaded.name, expected);
        assert.equal(loaded.source, 'builtin');
        assert.ok(loaded.body.length > 50);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
