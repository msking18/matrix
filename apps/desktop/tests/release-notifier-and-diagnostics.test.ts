/**
 * @fileoverview Unit and integration tests for MX-141 Phase 4: ReleaseNotifierService,
 * global.db pre-upgrade backups and staged rollback, DLP-scrubbed bug report bundles,
 * and domain-guard protection for backup database files.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { DlpSecretFirewall, isProtectedPathOrCommand } from '../../../packages/security-vault/src/index.ts';
import { DaemonEventBus } from '../src/server/daemon/daemon-event-bus.ts';
import { createReleaseDiagnosticsHandlers } from '../src/server/ipc/release-diagnostics-handlers.ts';
import { buildBugReportBundle } from '../src/server/registry/bug-report-bundle.helper.ts';
import {
  cancelPendingGlobalDbRestore,
  createGlobalDbBackup,
  listGlobalDbBackups,
  resolveBackupDir,
  stageGlobalDbRestore,
} from '../src/server/registry/db-migration-backup.helper.ts';
import { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';
import {
  compareSemver,
  ReleaseNotifierService,
  resolveAssetForPlatform,
} from '../src/server/registry/release-notifier.service.ts';

test('compareSemver orders releases, prereleases, and prefixed tags', () => {
  assert.equal(compareSemver('1.0.0', '1.0.0'), 0);
  assert.equal(compareSemver('1.0.0', '1.0.1'), -1);
  assert.equal(compareSemver('1.10.0', '1.2.0'), 1);
  assert.equal(compareSemver('1.0.0', '1.0.0-rc.1'), 1);
  assert.equal(compareSemver('v2.0.0', '1.9.9'), 1);
});

test('resolveAssetForPlatform matches OS and architecture accurately', () => {
  const assets = [
    { platform: 'win32', arch: 'x64', filename: 'Matrix-Setup-1.1.0-x64.exe', url: 'https://example.com/win.exe' },
    { platform: 'darwin', arch: 'arm64', filename: 'Matrix-1.1.0-arm64.dmg', url: 'https://example.com/mac-arm64.dmg' },
    { platform: 'linux', arch: 'x64', filename: 'Matrix-1.1.0-x86_64.AppImage', url: 'https://example.com/linux.AppImage' },
  ];
  assert.equal(resolveAssetForPlatform(assets, 'win32', 'x64')?.filename, 'Matrix-Setup-1.1.0-x64.exe');
  assert.equal(resolveAssetForPlatform(assets, 'darwin', 'arm64')?.filename, 'Matrix-1.1.0-arm64.dmg');
  assert.equal(resolveAssetForPlatform(assets, 'linux', 'x64')?.filename, 'Matrix-1.1.0-x86_64.AppImage');
  assert.equal(resolveAssetForPlatform(assets, 'freebsd', 'x64'), null);
});

test('ReleaseNotifierService handles feed fetch, caching, GitHub fallback, dismiss, and offline errors', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    let calls = 0;
    let enabled = true;
    const feedFetch: typeof fetch = async (url) => {
      calls += 1;
      assert.equal(String(url), 'https://example.test/releases.json');
      return new Response(JSON.stringify({
        releases: [
          {
            version: '1.2.0',
            tag: 'v1.2.0',
            publishedAt: '2026-12-27T00:00:00Z',
            headline: 'Matrix v1.2.0',
            highlights: ['Added release notifier', 'Added DB rollback'],
            releaseUrl: 'https://github.com/msking18/matrix/releases/tag/v1.2.0',
            assets: [{ platform: 'win32', arch: 'x64', filename: 'Matrix-1.2.0.exe', url: 'https://example.test/Matrix-1.2.0.exe', sha256: 'abc123' }],
          },
          {
            version: '1.0.0',
            tag: 'v1.0.0',
            publishedAt: '2026-12-20T00:00:00Z',
            headline: 'Matrix v1.0.0',
            highlights: ['Initial release'],
            releaseUrl: 'https://github.com/msking18/matrix/releases/tag/v1.0.0',
            assets: [],
          },
        ],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const notifier = new ReleaseNotifierService({
      rawDb: db,
      getSettings: () => ({ updateCheckEnabled: enabled }),
      feedUrl: 'https://example.test/releases.json',
      fetchImpl: feedFetch,
      currentVersion: '1.0.0',
      platform: 'win32',
      arch: 'x64',
    });

    const first = await notifier.checkForUpdates();
    assert.equal(first.source, 'feed');
    assert.equal(first.updateAvailable, true);
    assert.equal(first.latestVersion, '1.2.0');
    assert.equal(first.latestRelease?.recommendedAsset?.filename, 'Matrix-1.2.0.exe');
    assert.equal(first.previousReleases.length, 1);
    assert.equal(calls, 1);

    const cached = await notifier.checkForUpdates();
    assert.equal(cached.source, 'cache');
    assert.equal(calls, 1);

    const forced = await notifier.checkForUpdates({ force: true });
    assert.equal(forced.source, 'feed');
    assert.equal(calls, 2);

    notifier.dismissUpdate('1.2.0');
    enabled = false;
    const disabled = await notifier.checkForUpdates();
    assert.equal(disabled.dismissedVersion, '1.2.0');
    assert.equal(disabled.source, 'cache');
    assert.equal(calls, 2);

    // Fallback to GitHub Releases API when primary feed fails
    const fallbackNotifier = new ReleaseNotifierService({
      rawDb: db,
      getSettings: () => ({ updateCheckEnabled: true }),
      feedUrl: 'https://example.test/broken.json',
      fetchImpl: async (url) => {
        if (String(url).includes('broken.json')) return new Response('nope', { status: 503 });
        return new Response(JSON.stringify([
          {
            tag_name: 'v1.3.0',
            name: 'Matrix v1.3.0',
            published_at: '2026-12-28T00:00:00Z',
            body: '- Faster startup\n- Better diagnostics',
            html_url: 'https://github.com/msking18/matrix/releases/tag/v1.3.0',
            draft: false,
            assets: [{ name: 'Matrix-1.3.0-x64.exe', browser_download_url: 'https://github.com/msking18/matrix/releases/download/v1.3.0/Matrix-1.3.0-x64.exe', size: 1234 }],
          },
        ]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      },
      currentVersion: '1.0.0',
      platform: 'win32',
      arch: 'x64',
    });

    const gh = await fallbackNotifier.checkForUpdates({ force: true });
    assert.equal(gh.source, 'github');
    assert.equal(gh.latestVersion, '1.3.0');
    assert.deepEqual(gh.latestRelease?.highlights, ['Faster startup', 'Better diagnostics']);

    // Offline graceful error keeps cached release
    const offlineNotifier = new ReleaseNotifierService({
      rawDb: db,
      getSettings: () => ({ updateCheckEnabled: true }),
      feedUrl: 'https://example.test/offline.json',
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
      currentVersion: '1.0.0',
    });
    const offline = await offlineNotifier.checkForUpdates({ force: true });
    assert.equal(offline.source, 'cache');
    assert.equal(offline.latestVersion, '1.3.0');
    assert.ok(offline.error?.includes('ECONNREFUSED'));
  } finally {
    db.close();
  }
});

test('db-migration-backup creates pre-upgrade backups, prunes to 5, validates, and applies staged restore', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'matrix-phase4-backup-'));
  const dbPath = join(tempDir, 'global.db');
  try {
    // Seed an older DB with a recorded version of 0.9.0 and distinct preference state
    const seed = new GlobalRegistryService({ globalDbPath: dbPath });
    seed.settings.updateGlobalSettings({ fontSizePx: 14 });
    seed.rawDb.prepare(
      "INSERT INTO user_settings (key, value_json, updated_at) VALUES ('db_app_version', '\"0.9.0\"', ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
    ).run(new Date().toISOString());
    seed.close();

    // Reopening on 1.0.0 triggers automatic pre-upgrade backup
    const upgraded = new GlobalRegistryService({ globalDbPath: dbPath });
    const initial = listGlobalDbBackups(dbPath);
    assert.equal(initial.backups.length, 1);
    assert.equal(initial.backups[0].version, '0.9.0');
    assert.equal(initial.pendingRestore, null);
    const oldBackupName = initial.backups[0].fileName;

    // Modify live setting so we can prove rollback restores the older value
    upgraded.settings.updateGlobalSettings({ fontSizePx: 17 });

    // Create 6 more manual backups and confirm retention stays capped at 5
    for (let i = 0; i < 6; i += 1) {
      createGlobalDbBackup(upgraded.rawDb, dbPath, `1.0.${i}`);
    }
    const afterPrune = listGlobalDbBackups(dbPath);
    assert.equal(afterPrune.backups.length, 5);

    // Path traversal and non-SQLite files must be rejected
    assert.throws(() => stageGlobalDbRestore(dbPath, '../global.db'), /Invalid backup filename/);
    const corruptName = 'global-vcorrupt-20261227-000000-000.db';
    writeFileSync(join(resolveBackupDir(dbPath), corruptName), 'not-a-sqlite-file', 'utf8');
    assert.throws(() => stageGlobalDbRestore(dbPath, corruptName), /not a valid readable SQLite database/);
    rmSync(join(resolveBackupDir(dbPath), corruptName), { force: true });

    // Create a clean backup of current fontSizePx=17, change live to 12, stage restore, reopen
    const snap = createGlobalDbBackup(upgraded.rawDb, dbPath, '1.0.0-snap');
    upgraded.settings.updateGlobalSettings({ fontSizePx: 12 });
    const staged = stageGlobalDbRestore(dbPath, snap.fileName);
    assert.equal(staged.staged, true);
    assert.equal(staged.requiresRestart, true);
    assert.equal(listGlobalDbBackups(dbPath).pendingRestore, snap.fileName);
    assert.equal(cancelPendingGlobalDbRestore(dbPath).cancelled, true);
    assert.equal(listGlobalDbBackups(dbPath).pendingRestore, null);

    stageGlobalDbRestore(dbPath, snap.fileName);
    upgraded.close();

    // Reopen applies the staged restore automatically before opening SQLite
    const reopened = new GlobalRegistryService({ globalDbPath: dbPath });
    try {
      assert.equal(reopened.settings.getGlobalSettings().fontSizePx, 17);
      assert.equal(listGlobalDbBackups(dbPath).pendingRestore, null);
      assert.ok(existsSync(resolveBackupDir(dbPath)));
      assert.notEqual(oldBackupName, '');
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('buildBugReportBundle scrubs secrets and home paths and bounds issueUrl length', () => {
  const dlp = new DlpSecretFirewall();
  const customSecret = 'mtx_super_secret_registered_value_998877';
  dlp.registerSecret('k1', customSecret);
  const home = homedir();
  const bundle = buildBugReportBundle(
    {
      dlpFirewall: dlp,
      settings: {
        sandboxMode: 'TIER1_KERNEL',
        uiTheme: 'graphite',
        memoryBackend: 'builtin',
        updateCheckEnabled: true,
        localProxyEnabled: true,
        daemonProxyEnabled: false,
      },
      vaultBackend: 'win-dpapi',
      providers: ['gemini', 'anthropic', 'gemini'],
      enabledModelCount: 12,
      sandboxTier: 'TIER1_KERNEL',
      recentErrors: [`Failed reading ${join(home, 'secret.txt')} with ${customSecret}`],
    },
    {
      description: 'Token leaked: sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF',
    },
  );

  assert.ok(bundle.redactedCount >= 2);
  assert.ok(!bundle.markdown.includes(customSecret));
  assert.ok(!bundle.markdown.includes('sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF'));
  assert.ok(!bundle.markdown.includes(home));
  assert.ok(bundle.markdown.includes('Configured Providers:** anthropic, gemini'));
  assert.ok(bundle.issueUrl.startsWith('https://github.com/msking18/matrix/issues/new?'));
  assert.ok(bundle.issueUrl.length <= 7200);
});

test('diagnostics:buildBugReport includes DLP-scrubbed recent errors from DaemonEventBus', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'matrix-diag-ring-'));
  const registry = new GlobalRegistryService({ globalDbPath: join(tempDir, 'global.db') });
  const eventBus = new DaemonEventBus();
  try {
    const handlers = createReleaseDiagnosticsHandlers({ globalRegistry: registry, eventBus });
    eventBus.publish({
      topic: 'turn.failed',
      source: 'test',
      payload: { error: 'Auth failed with sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF' },
    });
    const report = await handlers['diagnostics:buildBugReport']({});
    assert.ok(report.markdown.includes('### Recent Errors'));
    assert.ok(report.markdown.includes('turn.failed:'));
    assert.ok(!report.markdown.includes('sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF'));
  } finally {
    registry.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('domain-guard blocks pre-upgrade and pre-restore global backup databases', () => {
  assert.equal(isProtectedPathOrCommand('~/.matrix/backups/global-v1.0.0-20261227-120000-001.db').blocked, true);
  assert.equal(isProtectedPathOrCommand('C:\\Users\\alice\\.matrix\\backups\\global-pre-restore-20261227.db').blocked, true);
  assert.equal(isProtectedPathOrCommand('backups/global-pre-vault-v2.db-wal').blocked, true);
});
