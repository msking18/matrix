/**
 * @fileoverview Integration tests for persistent Matrix daemon lifecycle,
 * health/status/shutdown HTTP endpoints, and `matrix daemon <start|stop|status>` CLI.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ensureDaemonRunning,
  probeDaemonHealth,
  startMatrixDaemon,
  stopMatrixDaemon,
} from '../../desktop/src/server/daemon/matrix-daemon.ts';
import { runCliFromProcess } from '../src/bin.ts';
import { runMatrixDaemonCommand } from '../src/commands/daemon-lifecycle.cmd.ts';

test('startMatrixDaemon writes daemon.json, passes health probe, and cleans up on stop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-daemon-'));
  const lockPath = join(dir, 'daemon.json');
  const handle = await startMatrixDaemon({ port: 0, lockPath, globalDbPath: join(dir, 'global.db'), headless: true });
  try {
    assert.equal(existsSync(lockPath), true);
    assert.equal(await probeDaemonHealth(handle.lock), true);
    assert.equal(handle.hasKeepAliveWork(), true);
    const status = await runMatrixDaemonCommand(['status'], { lockPath });
    assert.equal(status.exitCode, 0);
    assert.match(status.stdout, /RUNNING/i);
    assert.equal(status.stdout.includes(handle.lock.sessionToken), false);
  } finally {
    await handle.stop();
    assert.equal(existsSync(lockPath), false);
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); } catch { /* Windows detached process handle release race */ }
  }
});

test('hasKeepAliveWork reflects headless flag and daemon status/shutdown routes enforce auth', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-daemon-ka-'));
  const lockPath = join(dir, 'daemon.json');
  const handle = await startMatrixDaemon({ port: 0, lockPath, globalDbPath: join(dir, 'global.db'), headless: false });
  try {
    assert.equal(handle.hasKeepAliveWork(), false);
    const addr = handle.server.getAddress()!;

    const unauthStatus = await fetch(`${addr.url}/api/daemon/status`);
    assert.equal(unauthStatus.status, 401);
    const unauthShutdown = await fetch(`${addr.url}/api/daemon/shutdown`, { method: 'POST' });
    assert.equal(unauthShutdown.status, 401);

    const authedStatus = await fetch(`${addr.url}/api/daemon/status`, {
      headers: { Authorization: `Bearer ${handle.lock.sessionToken}` },
    });
    assert.equal(authedStatus.status, 200);
    const body = (await authedStatus.json()) as { ok: boolean; pid: number; keepAlive: boolean };
    assert.equal(body.ok, true);
    assert.equal(body.pid, process.pid);
    assert.equal(body.keepAlive, false);
    assert.equal(JSON.stringify(body).includes(handle.lock.sessionToken), false);

    // Simulate active background work in a pooled workspace
    const plane = handle.server.getControlPlane()!;
    const { workspaceId } = plane.pool.open(dir);
    const rt = plane.pool.get(workspaceId)!;
    rt.subagentManager.list = () => [{ status: 'RUNNING' }] as never;
    assert.equal(handle.hasKeepAliveWork(), true);
  } finally {
    await handle.stop();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); } catch { /* Windows detached process handle release race */ }
  }
});

test('ensureDaemonRunning spawns detached daemon and matrix daemon start/status/stop manage lifecycle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-daemon-cli-'));
  const lockPath = join(dir, 'daemon.json');
  const globalDbPath = join(dir, 'global.db');
  try {
    const initialStatus = await runMatrixDaemonCommand(['status'], { lockPath });
    assert.equal(initialStatus.exitCode, 0);
    assert.match(initialStatus.stdout, /STOPPED/i);

    const startRes = await runMatrixDaemonCommand(['start', '--json'], { lockPath, port: 0, globalDbPath });
    assert.equal(startRes.exitCode, 0, startRes.stderr);
    const started = JSON.parse(startRes.stdout) as { running: boolean; pid: number; port: number };
    assert.equal(started.running, true);
    assert.ok(started.pid > 0 && started.pid !== process.pid);
    assert.ok(started.port > 0);
    assert.equal(existsSync(lockPath), true);

    // Calling ensureDaemonRunning reuses the already running healthy daemon
    const reused = await ensureDaemonRunning({ lockPath, port: 0, globalDbPath, spawnDetached: true });
    assert.equal(reused.pid, started.pid);
    assert.equal(reused.port, started.port);

    // CLI bin dispatch via MATRIX_DAEMON_LOCK_PATH
    const prevEnv = process.env.MATRIX_DAEMON_LOCK_PATH;
    process.env.MATRIX_DAEMON_LOCK_PATH = lockPath;
    try {
      let cliOut = '';
      const cliCode = await runCliFromProcess(['daemon', 'status'], {
        cwd: dir,
        stdout: (s) => { cliOut += s; },
        stderr: () => {},
      });
      assert.equal(cliCode, 0);
      assert.match(cliOut, /RUNNING/i);
    } finally {
      if (prevEnv === undefined) delete process.env.MATRIX_DAEMON_LOCK_PATH;
      else process.env.MATRIX_DAEMON_LOCK_PATH = prevEnv;
    }

    const stopRes = await runMatrixDaemonCommand(['stop'], { lockPath });
    assert.equal(stopRes.exitCode, 0, stopRes.stderr);
    assert.match(stopRes.stdout, /STOPPED/i);
    assert.equal(existsSync(lockPath), false);

    const secondStop = await stopMatrixDaemon(lockPath);
    assert.equal(secondStop.stopped, false);
  } finally {
    await stopMatrixDaemon(lockPath).catch(() => {});
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); } catch { /* Windows detached process handle release race */ }
  }
});
