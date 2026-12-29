/**
 * @fileoverview Cross-process OS Keychain master key provider for Matrix Vault v2.
 * Supports Windows DPAPI, macOS Login Keychain, Linux `secret-tool` (libsecret),
 * and a `0600` keyfile fallback with cross-process locking and pinned-backend guards.
 */

import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, existsSync, mkdirSync, openSync,
  readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type OsKeychainBackend = 'dpapi' | 'macos-keychain' | 'linux-secret-tool' | 'file-fallback' | 'env-override' | 'ephemeral-memory';
export interface KeychainExecResult { status: number | null; stdout: Buffer; stderr: Buffer; error?: Error; }
export type KeychainExecRunner = (cmd: string, args: string[], opts: { input?: Buffer; timeoutMs: number }) => KeychainExecResult;
export interface OsKeychainOptions {
  keyDir?: string | null;
  explicitPassphrase?: string;
  pinnedBackend?: OsKeychainBackend | null;
  platform?: NodeJS.Platform;
  backendOverride?: OsKeychainBackend;
  execRunner?: KeychainExecRunner;
}
export interface OsKeychainResult { secret: Buffer; backend: OsKeychainBackend; warning?: string; keyFilePath?: string; created: boolean; }
type PersistedBackend = 'dpapi' | 'macos-keychain' | 'linux-secret-tool' | 'file-fallback';

const SERVICE_NAME = 'matrix.agent.harness';
const DPAPI_ENTROPY = 'matrix.agent.harness.vault.v2';
const KEY_BYTES = 32, LOCK_STALE_MS = 30_000, LOCK_TIMEOUT_MS = 25_000, LOCK_POLL_MS = 25, EXEC_TIMEOUT_MS = 20_000;
const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));
const PERSISTED_BACKENDS = new Set<string>(['dpapi', 'macos-keychain', 'linux-secret-tool', 'file-fallback']);

const defaultExecRunner: KeychainExecRunner = (cmd, args, opts) => {
  const res = spawnSync(cmd, args, { input: opts.input, timeout: opts.timeoutMs, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  return {
    status: res.status,
    stdout: Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout ?? ''),
    stderr: Buffer.isBuffer(res.stderr) ? res.stderr : Buffer.from(res.stderr ?? ''),
    ...(res.error ? { error: res.error } : {}),
  };
};

function toSlowBuf(src: Uint8Array): Buffer { const buf = Buffer.allocUnsafeSlow(src.byteLength); buf.set(src); return buf; }

function decodeKeyBytes(raw: Buffer): Buffer | null {
  if (raw.byteLength === KEY_BYTES) return toSlowBuf(raw);
  const text = raw.toString('utf8').trim();
  if (/^[0-9a-fA-F]{64}$/.test(text)) return toSlowBuf(Buffer.from(text, 'hex'));
  if (/^[A-Za-z0-9+/]{43}=?$/.test(text)) {
    const decoded = Buffer.from(text, 'base64');
    if (decoded.byteLength === KEY_BYTES) {
      const slow = toSlowBuf(decoded);
      decoded.fill(0);
      return slow;
    }
    decoded.fill(0);
  }
  return null;
}

function canonicalDir(dir: string): string {
  const abs = resolve(dir);
  try { return existsSync(abs) ? realpathSync(abs) : abs; } catch { return abs; }
}

/** Resolves the key directory associated with a SQLite `dbPath`, or `null` for `:memory:`. */
export function resolveKeyDirForDbPath(dbPath?: string): string | null {
  if (!dbPath) return canonicalDir(join(homedir(), '.matrix'));
  const trimmed = dbPath.trim();
  if (trimmed === ':memory:' || trimmed.startsWith('file::memory:')) return null;
  if (trimmed.startsWith('file:')) {
    try { return canonicalDir(dirname(fileURLToPath(trimmed))); }
    catch { return canonicalDir(join(homedir(), '.matrix')); }
  }
  return canonicalDir(dirname(trimmed));
}

function withKeyDirLock<T>(keyDir: string, fn: () => T): T {
  mkdirSync(keyDir, { recursive: true });
  const lockPath = join(keyDir, '.vault-key.lock');
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let fd: number | null = null;
  while (fd === null) {
    try {
      fd = openSync(lockPath, 'wx', 0o600);
      writeSync(fd, `${process.pid}:${Date.now()}`);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') throw err;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lockPath);
          continue;
        }
      } catch { continue; }
      if (Date.now() >= deadline) throw new Error(`Timed out acquiring vault key lock at ${lockPath}`);
      Atomics.wait(SLEEP_ARR, 0, 0, LOCK_POLL_MS);
    }
  }
  try {
    return fn();
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
    try { unlinkSync(lockPath); } catch { /* ignore */ }
  }
}

function buildAccountName(keyDir: string): string {
  const defaultDir = canonicalDir(join(homedir(), '.matrix'));
  const norm = process.platform === 'win32' ? (p: string) => p.toLowerCase() : (p: string) => p;
  if (norm(keyDir) === norm(defaultDir)) return 'vault-master-key-v2';
  return `vault-master-key-v2-${createHash('sha256').update(keyDir).digest('hex').slice(0, 12)}`;
}

function dpapiTransform(mode: 'protect' | 'unprotect', payload: Buffer, run: KeychainExecRunner): Buffer {
  const op = mode === 'protect' ? 'Protect' : 'Unprotect';
  const script = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Security',
    '$b64 = [Console]::In.ReadToEnd().Trim()',
    '$data = [Convert]::FromBase64String($b64)',
    `$ent = [Text.Encoding]::UTF8.GetBytes('${DPAPI_ENTROPY}')`,
    `$out = [System.Security.Cryptography.ProtectedData]::${op}($data, $ent, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)`,
    '[Console]::Out.Write([Convert]::ToBase64String($out))',
  ].join('; ');
  const b64In = Buffer.from(payload.toString('base64'), 'utf8');
  const res = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { input: b64In, timeoutMs: EXEC_TIMEOUT_MS });
  b64In.fill(0);
  if (res.error || res.status !== 0) {
    throw new Error(`Windows DPAPI ${mode} failed (status=${String(res.status)})`);
  }
  const decoded = Buffer.from(res.stdout.toString('utf8').trim(), 'base64');
  res.stdout.fill(0);
  return decoded;
}

function handleDpapi(keyDir: string, run: KeychainExecRunner): OsKeychainResult {
  const keyFilePath = join(keyDir, 'vault.key.dpapi');
  if (existsSync(keyFilePath)) {
    const sealed = readFileSync(keyFilePath);
    const raw = dpapiTransform('unprotect', sealed, run);
    const decoded = decodeKeyBytes(raw);
    raw.fill(0);
    if (!decoded) throw new Error('DPAPI vault key payload is invalid length');
    return { secret: decoded, backend: 'dpapi', keyFilePath, created: false };
  }
  const fresh = randomBytes(KEY_BYTES);
  try {
    const sealed = dpapiTransform('protect', fresh, run);
    const tmp = `${keyFilePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, sealed, { mode: 0o600 });
    renameSync(tmp, keyFilePath);
    return { secret: toSlowBuf(fresh), backend: 'dpapi', keyFilePath, created: true };
  } finally {
    fresh.fill(0);
  }
}

function handleMacos(account: string, run: KeychainExecRunner): OsKeychainResult {
  const find = run('/usr/bin/security', ['find-generic-password', '-s', SERVICE_NAME, '-a', account, '-w'], { timeoutMs: EXEC_TIMEOUT_MS });
  if (find.error) throw new Error('macOS security CLI unavailable');
  if (find.status === 0) {
    const decoded = decodeKeyBytes(find.stdout);
    find.stdout.fill(0);
    if (!decoded) throw new Error('macOS Keychain vault key entry is invalid');
    return { secret: decoded, backend: 'macos-keychain', created: false };
  }
  const fresh = randomBytes(KEY_BYTES);
  const cmdBuf = Buffer.from(`add-generic-password -s ${SERVICE_NAME} -a ${account} -w ${fresh.toString('hex')}\n`, 'utf8');
  try {
    const add = run('/usr/bin/security', ['-i'], { input: cmdBuf, timeoutMs: EXEC_TIMEOUT_MS });
    if (add.error || add.status !== 0) throw new Error(`macOS Keychain store failed (status=${String(add.status)})`);
    return { secret: toSlowBuf(fresh), backend: 'macos-keychain', created: true };
  } finally {
    cmdBuf.fill(0);
    fresh.fill(0);
  }
}

function handleLinuxSecretTool(account: string, run: KeychainExecRunner): OsKeychainResult {
  const lookup = run('secret-tool', ['lookup', 'service', SERVICE_NAME, 'account', account], { timeoutMs: EXEC_TIMEOUT_MS });
  if (lookup.error) throw new Error('Linux secret-tool unavailable');
  if (lookup.status === 0) {
    const decoded = decodeKeyBytes(lookup.stdout);
    lookup.stdout.fill(0);
    if (decoded) return { secret: decoded, backend: 'linux-secret-tool', created: false };
  }
  const fresh = randomBytes(KEY_BYTES);
  const hexBuf = Buffer.from(fresh.toString('hex'), 'utf8');
  try {
    const store = run('secret-tool', ['store', '--label=Matrix Vault Master Key', 'service', SERVICE_NAME, 'account', account], { input: hexBuf, timeoutMs: EXEC_TIMEOUT_MS });
    if (store.error || store.status !== 0) throw new Error(`Linux secret-tool store failed (status=${String(store.status)})`);
    return { secret: toSlowBuf(fresh), backend: 'linux-secret-tool', created: true };
  } finally {
    hexBuf.fill(0);
    fresh.fill(0);
  }
}

function handleFileFallback(keyDir: string, warning?: string): OsKeychainResult {
  const keyFilePath = join(keyDir, 'vault.key');
  if (existsSync(keyFilePath)) {
    const raw = readFileSync(keyFilePath);
    const decoded = decodeKeyBytes(raw);
    raw.fill(0);
    if (!decoded) throw new Error(`Vault key file is invalid: ${keyFilePath}`);
    return { secret: decoded, backend: 'file-fallback', keyFilePath, created: false, ...(warning ? { warning } : {}) };
  }
  const fresh = randomBytes(KEY_BYTES);
  try {
    writeFileSync(keyFilePath, fresh, { flag: 'wx', mode: 0o600 });
    try { chmodSync(keyFilePath, 0o600); } catch { /* ignore on win32 */ }
    return { secret: toSlowBuf(fresh), backend: 'file-fallback', keyFilePath, created: true, ...(warning ? { warning } : {}) };
  } finally {
    fresh.fill(0);
  }
}

function runBackend(b: PersistedBackend, keyDir: string, account: string, run: KeychainExecRunner): OsKeychainResult {
  if (b === 'dpapi') return handleDpapi(keyDir, run);
  if (b === 'macos-keychain') return handleMacos(account, run);
  if (b === 'linux-secret-tool') return handleLinuxSecretTool(account, run);
  return handleFileFallback(keyDir);
}

/** Resolves or atomically creates a 32-byte OS Keychain master key for Matrix Vault v2. */
export function resolveOrCreateOsKeychainSecret(options: OsKeychainOptions = {}): OsKeychainResult {
  const envPass = options.explicitPassphrase ?? (process.env.MATRIX_VAULT_PASSPHRASE?.trim() || undefined);
  if (envPass !== undefined) {
    const tmp = Buffer.from(envPass, 'utf8');
    const secret = toSlowBuf(tmp);
    tmp.fill(0);
    return { secret, backend: 'env-override', created: false };
  }
  if (options.keyDir === null) {
    const fresh = randomBytes(KEY_BYTES);
    const secret = toSlowBuf(fresh);
    fresh.fill(0);
    return { secret, backend: 'ephemeral-memory', created: true };
  }

  const keyDir = canonicalDir(options.keyDir ?? join(homedir(), '.matrix'));
  const account = buildAccountName(keyDir);
  const run = options.execRunner ?? defaultExecRunner;
  const pinned = options.pinnedBackend && PERSISTED_BACKENDS.has(options.pinnedBackend) ? (options.pinnedBackend as PersistedBackend) : null;
  const plat = options.platform ?? process.platform;
  const envOverride = process.env.MATRIX_VAULT_KEY_BACKEND?.trim();
  const preferred: PersistedBackend =
    (options.backendOverride && PERSISTED_BACKENDS.has(options.backendOverride) ? (options.backendOverride as PersistedBackend) : undefined) ??
    (envOverride && PERSISTED_BACKENDS.has(envOverride) ? (envOverride as PersistedBackend) : undefined) ??
    (plat === 'win32' ? 'dpapi' : plat === 'darwin' ? 'macos-keychain' : plat === 'linux' ? 'linux-secret-tool' : 'file-fallback');

  return withKeyDirLock(keyDir, () => {
    if (pinned) return runBackend(pinned, keyDir, account, run);
    if (preferred === 'file-fallback') return handleFileFallback(keyDir);
    try {
      return runBackend(preferred, keyDir, account, run);
    } catch {
      const warning = preferred === 'linux-secret-tool'
        ? 'OS keyring (secret-tool) unavailable; stored vault master key in 0600 keyfile'
        : `OS keychain backend (${preferred}) unavailable; stored vault master key in 0600 keyfile`;
      return handleFileFallback(keyDir, warning);
    }
  });
}
