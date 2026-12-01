/**
 * @fileoverview Unit tests for `@matrix/security-vault` covering all 6 Zero-Trust layers.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  VaultEnclave,
  extractKeyHint,
  DlpSecretFirewall,
  DLP_REDACTION_PLACEHOLDER,
  createCleanProcessEnv,
  maskDotEnvContent,
  VaultHttpSigner,
  EphemeralTokenManager,
  isProtectedPathOrCommand,
} from '../src/index.ts';

describe('VaultEnclave (Layer 1 & Layer 2)', () => {
  it('encrypts, decrypts ephemerally, and zeroes buffer on success and error', async () => {
    const enclave = new VaultEnclave('unit-test-master-secret');
    const secret = 'sk-test-matrix-secret-9f2a';
    const blob = enclave.encryptSecret(secret);
    assert.equal(extractKeyHint(secret), '...9f2a');

    let capturedBuf: Buffer | undefined;
    const result = await enclave.withEphemeralSecret(blob, (buf) => {
      capturedBuf = buf;
      assert.equal(buf.toString('utf8'), secret);
      return 'ok';
    });
    assert.equal(result, 'ok');
    assert.ok(capturedBuf && capturedBuf.every((b) => b === 0));

    let thrownBuf: Buffer | undefined;
    await assert.rejects(
      enclave.withEphemeralSecret(blob, (buf) => {
        thrownBuf = buf;
        throw new Error('boom');
      }),
      /boom/,
    );
    assert.ok(thrownBuf && thrownBuf.every((b) => b === 0));

    const tampered = new Uint8Array(blob);
    tampered[tampered.length - 1] ^= 0xff;
    await assert.rejects(enclave.withEphemeralSecret(tampered, () => 'never'));
    enclave.destroy();
    assert.throws(() => enclave.encryptSecret('after-destroy'), /destroyed/);
    await assert.rejects(() => enclave.withEphemeralSecret(blob, () => 'never'), /destroyed/);
  });
});

describe('DlpSecretFirewall (Layer 5)', () => {
  it('redacts raw, Base64, Hex, URL-encoded registered secrets and unregisters cleanly', () => {
    const fw = new DlpSecretFirewall();
    const secret = 'mtx_val+99/secret=42!';
    fw.registerSecret('k1', secret);

    const b64 = Buffer.from(secret, 'utf8').toString('base64');
    const hex = Buffer.from(secret, 'utf8').toString('hex');
    const url = encodeURIComponent(secret);
    const res = fw.scrub(`raw=${secret} b64=${b64} hex=${hex} url=${url}`);

    assert.equal(res.redactedCount, 4);
    for (const form of [secret, b64, hex, url]) assert.equal(res.sanitizedText.includes(form), false);
    assert.ok(res.sanitizedText.includes(DLP_REDACTION_PLACEHOLDER));

    fw.unregisterSecret('k1');
    assert.equal(fw.scrub(`raw=${secret}`).redactedCount, 0);
  });

  it('redacts standard provider patterns and high-entropy tokens while keeping benign text', () => {
    const fw = new DlpSecretFirewall();
    const google = `AIza${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r'}`;
    const ant = `sk-ant-${'AbCdEfGhIjKlMnOpQrSt1234'}`;
    const orKey = `sk-or-v1-${'0123456789abcdef01234567'}`;
    const highEntropy = 'a9K2mP7qX4zR8wN1vB6cT3yL5jH0dF8gS';
    const res = fw.scrub(`ok=hello world g=${google} a=${ant} o=${orKey} tok=${highEntropy}`);

    assert.equal(res.redactedCount, 4);
    assert.ok(res.matchedCategories.includes('pattern-google-api'));
    assert.ok(res.matchedCategories.includes('pattern-sk-ant'));
    assert.ok(res.matchedCategories.includes('pattern-sk-or'));
    assert.ok(res.matchedCategories.includes('high-entropy-token'));
    assert.ok(res.sanitizedText.startsWith('ok=hello world'));
  });
});

describe('Clean Environment & .env Masking (Layer 3)', () => {
  it('strips cloud keys, suffixed secrets, PATs, and secret-value hints while keeping safe vars', () => {
    const cleaned = createCleanProcessEnv({
      PATH: '/usr/bin', NODE_ENV: 'production', MATRIX_SESSION_NODE_ID: 'node_123',
      SAFE_APP_MODE: 'cli', SAFE_MODE: '1', UNUSED: undefined,
      GEMINI_API_KEY: 'AIza123', ANTHROPIC_API_KEY: 'sk-ant-123', GITHUB_TOKEN: 'ghp_123',
      PGPASSWORD: 'pg-pw', REDIS_URI: 'redis://localhost', SUPABASE_SERVICE_ROLE_KEY: 'srk',
      OPENAI_API_KEY_PROD: 'sk-prod', GH_PAT: 'pat-123', CUSTOM_RAW: 'AIza1234567890abcdef',
    });

    assert.equal(cleaned.PATH, '/usr/bin');
    assert.equal(cleaned.NODE_ENV, 'production');
    assert.equal(cleaned.MATRIX_SESSION_NODE_ID, 'node_123');
    assert.equal(cleaned.SAFE_APP_MODE, 'cli');
    assert.equal(cleaned.SAFE_MODE, '1');
    for (const k of ['GEMINI_API_KEY', 'ANTHROPIC_API_KEY', 'GITHUB_TOKEN', 'PGPASSWORD', 'REDIS_URI', 'SUPABASE_SERVICE_ROLE_KEY', 'OPENAI_API_KEY_PROD', 'GH_PAT', 'CUSTOM_RAW']) {
      assert.equal(k in cleaned, false, `Expected stripped: ${k}`);
    }
  });

  it('masks single-line and multi-line .env secrets while keeping safe scalars and comments', () => {
    const dbUrl = 'postgres://user:secret@db.local:5432/matrx';
    const raw = [
      '# Database config', '', `DATABASE_URL="${dbUrl}"`, 'PORT=3000', 'APP.PORT=8080',
      'NODE_ENV=development', 'GEMINI_API_KEY=AIzaSecretValueHere123',
      'PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY-----', 'MIIEowIBAAKCAQEAsecret', '-----END RSA PRIVATE KEY-----"',
    ].join('\n');
    const masked = maskDotEnvContent(raw);
    assert.ok(masked.includes('# Database config'));
    assert.ok(masked.includes(`DATABASE_URL=<REDACTED_SECRET_LEN_${dbUrl.length}>`));
    assert.ok(masked.includes('PORT=3000') && masked.includes('APP.PORT=8080'));
    assert.ok(masked.includes('GEMINI_API_KEY=<REDACTED_SECRET_LEN_22>'));
    assert.ok(masked.includes('<REDACTED_MULTILINE_CONTINUATION>'));
    assert.equal(masked.includes('MIIEowIBAAKCAQEAsecret'), false);
  });
});

describe('Domain Guard, Ephemeral Tokens & Protected Paths (Layer 4 & Layer 6)', () => {
  it('blocks SSRF / unpinned URLs and signs pinned provider endpoints', async () => {
    const enclave = new VaultEnclave('signer-secret');
    const signer = new VaultHttpSigner();
    const blob = enclave.encryptSecret('secret-key-xyz');

    assert.throws(() => signer.assertAllowedTargetUrl('openai', 'https://evil.example.com/v1'));
    assert.throws(() => signer.assertAllowedTargetUrl('openai', 'http://api.openai.com/v1/chat'));
    assert.throws(() => signer.assertAllowedTargetUrl('gemini', 'https://u:p@generativelanguage.googleapis.com'));

    const gemHeaders = await signer.buildSignedHeaders(
      'gemini',
      'https://generativelanguage.googleapis.com/v1beta/models',
      blob,
      enclave,
      { Authorization: 'Bearer hijack', 'content-type': 'application/json' },
    );
    assert.equal(gemHeaders['x-goog-api-key'], 'secret-key-xyz');
    assert.equal(gemHeaders['Authorization'], undefined);
    assert.equal(gemHeaders['content-type'], 'application/json');

    const antHeaders = await signer.buildSignedHeaders('anthropic', 'https://api.anthropic.com/v1/messages', blob, enclave);
    assert.equal(antHeaders['x-api-key'], 'secret-key-xyz');

    const localHeaders = await signer.buildSignedHeaders('ollama', 'http://127.0.0.1:11434/api/chat', blob, enclave);
    assert.equal(localHeaders['Authorization'], 'Bearer secret-key-xyz');
    enclave.destroy();
  });

  it('issues, validates loopback-only requests, rejects browser headers, and revokes by PID', () => {
    const mgr = new EphemeralTokenManager();
    const grant = mgr.issueToken({ pid: 4242, apiKeyId: 'key_1', conversationNodeId: 'node_1' });
    assert.ok(grant.token.startsWith('mtx_ephem_'));
    assert.equal(mgr.validateLoopbackRequest({ host: '127.0.0.1:11435' }, grant.token).apiKeyId, 'key_1');

    assert.throws(() => mgr.validateLoopbackRequest({ host: '127.0.0.1:11435', origin: 'http://evil.com' }, grant.token));
    assert.throws(() => mgr.validateLoopbackRequest({ host: '127.0.0.1:11435', 'sec-fetch-mode': 'cors' }, grant.token));
    assert.throws(() => mgr.validateLoopbackRequest({ host: 'evil.com:11435' }, grant.token));
    assert.throws(() => mgr.validateLoopbackRequest({ host: ['127.0.0.1:11435', 'evil.com'] }, grant.token), /duplicate/i);

    assert.equal(mgr.revokeByPid(4242), 1);
    assert.throws(() => mgr.validateLoopbackRequest({ host: '127.0.0.1:11435' }, grant.token));
  });

  it('blocks protected credential paths and OS credential commands', () => {
    const blockedTargets = [
      '/app/userData/matrix.db',
      'C:\\Users\\dev\\.ssh\\id_rsa',
      '~/.aws/credentials',
      '~/.config/gcloud/application_default_credentials.json',
      '/proc/self/environ',
      '/proc/1234/mem',
      'cmdkey /list',
      'VaultCmd /listcreds',
      'powershell Get-Credential',
      'security find-generic-password -s matrix',
      'secret-tool lookup service matrix',
      '.git/hooks/pre-commit',
      '.git/config',
      '.matrix/socket',
    ];
    for (const target of blockedTargets) {
      assert.equal(isProtectedPathOrCommand(target).blocked, true, `Expected blocked: ${target}`);
    }
    assert.equal(isProtectedPathOrCommand('src/index.ts').blocked, false);
  });
});
