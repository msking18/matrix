import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  isDaemonProcessAlive,
  readDaemonLock,
  readLiveDaemonLock,
  removeDaemonLock,
  resolveDaemonLockPath,
  writeDaemonLock,
} from '../src/server/daemon/daemon-lock.ts';
import { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';

test('writeDaemonLock persists info and readLiveDaemonLock purges stale dead PIDs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-lock-'));
  try {
    const lockPath = join(dir, 'daemon.json');
    writeDaemonLock(
      { pid: process.pid, host: '127.0.0.1', port: 4173, sessionToken: 'tok-live', startedAt: new Date().toISOString(), version: '0.1.0' },
      lockPath,
    );
    assert.equal(readLiveDaemonLock(lockPath)?.sessionToken, 'tok-live');
    writeDaemonLock(
      { pid: 999999, host: '127.0.0.1', port: 4173, sessionToken: 'tok-dead', startedAt: new Date().toISOString(), version: '0.1.0' },
      lockPath,
    );
    assert.equal(readLiveDaemonLock(lockPath), null);
    assert.equal(existsSync(lockPath), false);
    assert.equal(removeDaemonLock(lockPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('daemon-lock helpers resolve paths, validate PIDs, and guard expectedPid removal', () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-lock-extra-'));
  try {
    assert.equal(resolveDaemonLockPath(join(dir, 'custom.json')), resolve(dir, 'custom.json'));
    assert.equal(resolveDaemonLockPath(), join(homedir(), '.matrix', 'daemon.json'));
    assert.equal(isDaemonProcessAlive(process.pid), true);
    assert.equal(isDaemonProcessAlive(-1), false);
    assert.equal(isDaemonProcessAlive(0), false);

    const lockPath = join(dir, 'nested', 'daemon.json');
    writeDaemonLock(
      { pid: process.pid, host: '127.0.0.1', port: 4180, sessionToken: 'tok-1', startedAt: '2026-12-01T00:00:00.000Z', version: '0.1.0' },
      lockPath,
    );
    assert.equal(readDaemonLock(lockPath)?.port, 4180);
    assert.equal(removeDaemonLock(lockPath, process.pid + 1), false);
    assert.equal(existsSync(lockPath), true);
    assert.equal(removeDaemonLock(lockPath, process.pid), true);
    assert.equal(existsSync(lockPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GlobalRegistryService assigns stable workspaceId UUID and resolves by ID', () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-reg-'));
  const reg = new GlobalRegistryService({ globalDbPath: join(dir, 'global.db') });
  try {
    const a = reg.syncWorkspaceOpened(join(dir, 'proj-a'), 'Proj A', 'git');
    const a2 = reg.syncWorkspaceOpened(join(dir, 'proj-a'), 'Proj A Renamed', 'git');
    assert.ok(a.workspaceId && a.workspaceId.length >= 12);
    assert.equal(a2.workspaceId, a.workspaceId);
    assert.equal(reg.getWorkspaceById(a.workspaceId)?.workspaceName, 'Proj A Renamed');
    assert.equal(reg.resolveWorkspaceId(join(dir, 'proj-a')), a.workspaceId);
    assert.equal(reg.getWorkspaceById('non-existent'), null);
    assert.equal(reg.resolveWorkspaceId(join(dir, 'missing')), null);
  } finally {
    reg.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GlobalRegistryService migrates legacy workspace_registry rows without workspace_id', () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-reg-mig-'));
  const dbPath = join(dir, 'global.db');
  const legacyPath = resolve(join(dir, 'legacy-proj'));
  const legacyDb = new DatabaseSync(dbPath);
  legacyDb.exec(`
    CREATE TABLE workspace_registry (
      workspace_dir TEXT PRIMARY KEY,
      workspace_name TEXT NOT NULL,
      vcs_kind TEXT DEFAULT 'git',
      last_opened_at TEXT NOT NULL,
      archived_at TEXT
    );
  `);
  legacyDb.prepare(
    'INSERT INTO workspace_registry (workspace_dir, workspace_name, vcs_kind, last_opened_at, archived_at) VALUES (?, ?, ?, ?, NULL)',
  ).run(legacyPath, 'Legacy', 'git', '2026-12-01T00:00:00.000Z');
  legacyDb.close();

  const reg = new GlobalRegistryService({ globalDbPath: dbPath });
  try {
    const { active } = reg.listWorkspaces();
    assert.equal(active.length, 1);
    assert.ok(active[0].workspaceId && active[0].workspaceId.length >= 12);
    assert.equal(reg.resolveWorkspaceId(legacyPath), active[0].workspaceId);
    assert.equal(reg.getWorkspaceById(active[0].workspaceId)?.workspaceDir, legacyPath);
  } finally {
    reg.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
