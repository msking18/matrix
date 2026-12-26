/**
 * @fileoverview E2E smoke test verifying the compiled `dist/` bundles run under plain
 * Node 24 (without `--experimental-strip-types`), serve packaged UI assets, enforce
 * daemon auth/version, include production icons, and configure all 7 Electron Fuses.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { FuseV1Options, FuseVersion } from '@electron/fuses';
import { buildDist } from '../../scripts/build-dist.ts';
import { MATRIX_FUSE_CONFIG } from '../../scripts/after-pack-fuses.mjs';

const ROOT_DIR = resolve(process.cwd());
const DIST_DIR = join(ROOT_DIR, 'dist');

async function ensureBuilt(): Promise<void> {
  if (!existsSync(join(DIST_DIR, 'daemon', 'matrix-daemon.mjs')) || !existsSync(join(DIST_DIR, 'cli', 'bin.mjs'))) {
    await buildDist(ROOT_DIR);
  }
}

async function waitForDaemonLock(lockPath: string, timeoutMs = 12_000): Promise<{
  host: string; port: number; sessionToken: string; version: string; pid: number;
}> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(lockPath)) {
      try {
        const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
        if (lock?.port && lock?.sessionToken) return lock;
      } catch { /* still writing */ }
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for daemon lock at ${lockPath}`);
}

describe('MX-141 Phase 3 packaged dist & runtime smoke', () => {
  it('emits expected dist/ bundles, CLI shims, builtin skills, and valid icon headers', async () => {
    await ensureBuilt();
    for (const rel of [
      'electron/electron-main.mjs',
      'electron/electron-preload.cjs',
      'daemon/matrix-daemon.mjs',
      'daemon/plugin-worker-runner.mjs',
      'daemon/builtin-skills/matrix-automations-macros/SKILL.md',
      'cli/bin.mjs',
      'cli/matrix.cmd',
      'cli/matrix',
      'ui/index.html',
    ]) {
      assert.equal(existsSync(join(DIST_DIR, rel)), true, `missing dist/${rel}`);
    }

    const png = readFileSync(join(ROOT_DIR, 'resources', 'icon.png'));
    assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    const tray = readFileSync(join(ROOT_DIR, 'resources', 'tray-icon.png'));
    assert.deepEqual([...tray.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    const ico = readFileSync(join(ROOT_DIR, 'resources', 'icon.ico'));
    assert.deepEqual([...ico.subarray(0, 4)], [0x00, 0x00, 0x01, 0x00]);
    const icns = readFileSync(join(ROOT_DIR, 'resources', 'icon.icns'));
    assert.equal(icns.subarray(0, 4).toString('ascii'), 'icns');
  });

  it('enforces all 7 hardened Electron Fuses in after-pack-fuses.mjs', () => {
    assert.equal(MATRIX_FUSE_CONFIG.version, FuseVersion.V1);
    assert.equal(MATRIX_FUSE_CONFIG[FuseV1Options.RunAsNode], false);
    assert.equal(MATRIX_FUSE_CONFIG[FuseV1Options.EnableCookieEncryption], true);
    assert.equal(MATRIX_FUSE_CONFIG[FuseV1Options.EnableNodeOptionsEnvironmentVariable], false);
    assert.equal(MATRIX_FUSE_CONFIG[FuseV1Options.EnableNodeCliInspectArguments], false);
    assert.equal(MATRIX_FUSE_CONFIG[FuseV1Options.OnlyLoadAppFromAsar], true);
    assert.equal(MATRIX_FUSE_CONFIG[FuseV1Options.GrantFileProtocolExtraPrivileges], false);
    assert.equal(MATRIX_FUSE_CONFIG[FuseV1Options.EnableEmbeddedAsarIntegrityValidation], true);
  });

  it('runs compiled dist/cli/bin.mjs under plain Node 24 without strip-types', async () => {
    await ensureBuilt();
    const res = spawnSync(process.execPath, [join(DIST_DIR, 'cli', 'bin.mjs'), '--help'], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.match(res.stdout, /matrix/i);
  });

  it('runs compiled dist/daemon/matrix-daemon.mjs under plain Node 24 and serves dist/ui/', async () => {
    await ensureBuilt();
    const dir = mkdtempSync(join(tmpdir(), 'mx141-dist-daemon-'));
    const lockPath = join(dir, 'daemon.json');
    const globalDbPath = join(dir, 'global.db');
    const child = spawn(process.execPath, [join(DIST_DIR, 'daemon', 'matrix-daemon.mjs')], {
      env: {
        ...process.env,
        MATRIX_HOST: '127.0.0.1',
        MATRIX_PORT: '0',
        MATRIX_DAEMON_LOCK_PATH: lockPath,
        MATRIX_GLOBAL_DB_PATH: globalDbPath,
        MATRIX_HEADLESS: 'true',
        MATRIX_VAULT_KEY_BACKEND: 'file-fallback',
        MATRIX_ENV: 'production',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr?.on('data', (c) => { stderr += String(c); });
    const exited = new Promise<void>((res) => child.once('exit', () => res()));
    try {
      const lock = await waitForDaemonLock(lockPath);
      const base = `http://${lock.host}:${lock.port}`;

      const healthRes = await fetch(`${base}/api/health`);
      assert.equal(healthRes.status, 200, stderr);

      const uiRes = await fetch(`${base}/`);
      assert.equal(uiRes.status, 200);
      const html = await uiRes.text();
      assert.match(html.toLowerCase(), /<!doctype html|<html/);

      const statusRes = await fetch(`${base}/api/daemon/status`, {
        headers: { Authorization: `Bearer ${lock.sessionToken}` },
      });
      assert.equal(statusRes.status, 200);
      const status = (await statusRes.json()) as { version?: string };
      assert.equal(status.version, '1.0.0');

      const stopRes = await fetch(`${base}/api/daemon/shutdown`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${lock.sessionToken}` },
      });
      assert.equal(stopRes.status, 200);
      await exited;
    } finally {
      if (!child.killed) {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
