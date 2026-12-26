/**
 * @fileoverview Unit tests for VaultEnclave v2 buffer-native APIs, cross-process
 * OS Keychain master key resolution/locking, and hardened domain-guard rules.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  VaultEnclave,
  isProtectedPathOrCommand,
  resolveKeyDirForDbPath,
  resolveOrCreateOsKeychainSecret,
  type KeychainExecRunner,
} from '../src/index.ts';

describe('VaultEnclave v2 buffer-native & legacy compatibility helpers', () => {
  it('seals/unseals raw buffers synchronously and zeroes temporary buffers', () => {
    const enclave = new VaultEnclave(Buffer.alloc(32, 7));
    try {
      const secretBuf = Buffer.from('sk-test-buffer-secret-9988', 'utf8');
      const sealed = enclave.encryptSecretBuffer(secretBuf);
      assert.equal(enclave.canDecryptSync(sealed), true);

      let captured!: Buffer;
      const value = enclave.withEphemeralSecretSync(sealed, (buf) => {
        captured = buf;
        return buf.toString('utf8');
      });
      assert.equal(value, 'sk-test-buffer-secret-9988');
      assert.equal(captured.every((b) => b === 0), true);

      const other = new VaultEnclave(Buffer.alloc(32, 9));
      try { assert.equal(other.canDecryptSync(sealed), false); } finally { other.destroy(); }
    } finally {
      enclave.destroy();
    }
  });

  it('creates legacy machine enclave matching default VaultEnclave entropy', async () => {
    const legacy = VaultEnclave.createLegacyMachineEnclave();
    const defaultEnclave = new VaultEnclave();
    try {
      const sealed = defaultEnclave.encryptSecret('legacy-api-key-1234');
      const plain = await legacy.withEphemeralSecret(sealed, (b) => b.toString('utf8'));
      assert.equal(plain, 'legacy-api-key-1234');
    } finally {
      legacy.destroy();
      defaultEnclave.destroy();
    }
  });
});

describe('OS Keychain master key provider', () => {
  it('uses ephemeral in-memory key for :memory: DB without touching disk', () => {
    assert.equal(resolveKeyDirForDbPath(':memory:'), null);
    assert.equal(resolveKeyDirForDbPath('file::memory:?cache=shared'), null);
    const a = resolveOrCreateOsKeychainSecret({ keyDir: null });
    const b = resolveOrCreateOsKeychainSecret({ keyDir: null });
    assert.equal(a.backend, 'ephemeral-memory');
    assert.equal(a.secret.byteLength, 32);
    assert.equal(a.secret.equals(b.secret), false);
    a.secret.fill(0);
    b.secret.fill(0);
  });

  it('bypasses keychain when explicitPassphrase is provided', () => {
    const res = resolveOrCreateOsKeychainSecret({ keyDir: null, explicitPassphrase: 'custom-passphrase' });
    assert.equal(res.backend, 'env-override');
    assert.equal(res.secret.toString('utf8'), 'custom-passphrase');
    res.secret.fill(0);
  });

  it('sends macOS Keychain secret via stdin (-i), never argv', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mx-kc-mac-'));
    const calls: Array<{ cmd: string; args: string[]; input?: string }> = [];
    let storedHex = '';
    const runner: KeychainExecRunner = (cmd, args, opts) => {
      calls.push({ cmd, args, input: opts.input?.toString('utf8') });
      if (args[0] === 'find-generic-password') {
        if (!storedHex) return { status: 44, stdout: Buffer.alloc(0), stderr: Buffer.from('not found') };
        return { status: 0, stdout: Buffer.from(`${storedHex}\n`, 'utf8'), stderr: Buffer.alloc(0) };
      }
      if (args[0] === '-i') {
        const line = opts.input?.toString('utf8') ?? '';
        const match = line.match(/-w\s+([0-9a-f]{64})/);
        assert.ok(match, 'expected 64-char hex secret on stdin');
        storedHex = match[1]!;
        return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      }
      return { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    };
    try {
      const r1 = resolveOrCreateOsKeychainSecret({ keyDir: dir, platform: 'darwin', backendOverride: 'macos-keychain', execRunner: runner });
      assert.equal(r1.backend, 'macos-keychain');
      assert.equal(r1.created, true);
      assert.equal(calls.some((c) => c.args.includes(storedHex)), false, 'secret must not appear in argv');

      const r2 = resolveOrCreateOsKeychainSecret({ keyDir: dir, platform: 'darwin', backendOverride: 'macos-keychain', execRunner: runner });
      assert.equal(r2.created, false);
      assert.equal(r1.secret.equals(r2.secret), true);
      r1.secret.fill(0);
      r2.secret.fill(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to 0600 file-fallback with warning on unpinned Linux, but throws when pinned', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mx-kc-lin-'));
    const failingRunner: KeychainExecRunner = () => ({
      status: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), error: new Error('ENOENT'),
    });
    try {
      const unpinned = resolveOrCreateOsKeychainSecret({
        keyDir: dir, platform: 'linux', backendOverride: 'linux-secret-tool', execRunner: failingRunner,
      });
      assert.equal(unpinned.backend, 'file-fallback');
      assert.ok(unpinned.warning?.includes('secret-tool'));
      assert.ok(unpinned.keyFilePath && existsSync(unpinned.keyFilePath));
      unpinned.secret.fill(0);

      assert.throws(() => resolveOrCreateOsKeychainSecret({
        keyDir: dir, platform: 'linux', pinnedBackend: 'linux-secret-tool', execRunner: failingRunner,
      }), /secret-tool/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recovers stale .vault-key.lock file and preserves existing keyfile', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mx-kc-lock-'));
    const lockPath = join(dir, '.vault-key.lock');
    try {
      writeFileSync(lockPath, '999999:0', 'utf8');
      const old = new Date(Date.now() - 30_000);
      utimesSync(lockPath, old, old);

      const r1 = resolveOrCreateOsKeychainSecret({ keyDir: dir, backendOverride: 'file-fallback' });
      assert.equal(r1.backend, 'file-fallback');
      assert.equal(r1.created, true);
      assert.equal(existsSync(lockPath), false, 'lockfile must be cleaned up');

      const r2 = resolveOrCreateOsKeychainSecret({ keyDir: dir, backendOverride: 'file-fallback' });
      assert.equal(r2.created, false);
      assert.equal(r1.secret.equals(r2.secret), true);
      r1.secret.fill(0);
      r2.secret.fill(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('roundtrips real Windows DPAPI protection in isolated temp dir', (t) => {
    if (process.platform !== 'win32') { t.skip('Windows-only DPAPI test'); return; }
    const dir = mkdtempSync(join(tmpdir(), 'mx-kc-dpapi-'));
    try {
      const r1 = resolveOrCreateOsKeychainSecret({ keyDir: dir, backendOverride: 'dpapi' });
      assert.equal(r1.backend, 'dpapi');
      assert.equal(r1.created, true);
      assert.ok(readdirSync(dir).includes('vault.key.dpapi'));

      const r2 = resolveOrCreateOsKeychainSecret({ keyDir: dir, backendOverride: 'dpapi' });
      assert.equal(r2.backend, 'dpapi');
      assert.equal(r2.created, false);
      assert.equal(r1.secret.equals(r2.secret), true);
      r1.secret.fill(0);
      r2.secret.fill(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('domain-guard v2 vault rules', () => {
  it('blocks global DB, backups, vault key files, ProtectedData::Unprotect, and temp/impromptu', () => {
    for (const target of [
      'C:\\Users\\foo\\.matrix\\global.db',
      'C:\\Users\\foo\\.matrix\\global-pre-vault-v2.db',
      'C:\\Users\\foo\\.matrix\\global-pre-vault-v2.1700000000.db-wal',
      'C:\\Users\\foo\\.matrix\\vault.key',
      'C:\\Users\\foo\\.matrix\\vault.key.dpapi',
      'C:\\Users\\foo\\.matrix\\.vault-key.lock',
      '[System.Security.Cryptography.ProtectedData]::Unprotect($b,$e,0)',
      'C:\\Users\\foo\\.matrix\\temp\\impromptu\\imp-1',
    ]) {
      assert.equal(isProtectedPathOrCommand(target).blocked, true, `expected blocked: ${target}`);
    }
    assert.equal(isProtectedPathOrCommand('C:\\Users\\foo\\.matrix\\temp\\quick-chat\\qc-1').blocked, false);
  });
});
