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

  it('preserves benign data URLs, SRI hashes, asset filenames, identifiers, and large blobs', () => {
    const fw = new DlpSecretFirewall();
    const imgUrl = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/a9K2mP7qX4zR8wN1vB6cT3yL5jH0dF8gS==';
    const fontUrl = 'data:font/woff2;base64,d09GMgABAAAAA9K2mP7qX4zR8wN1vB6cT3yL5jH0dF8gSAAAA';
    const sriHtml = '<script src="app.js" integrity="sha384-a9K2mP7qX4zR8wN1vB6cT3yL5jH0dF8gSa9K2mP7qX4zR8wN1"></script>';
    const sriJson = '{"integrity": "sha512-a9K2mP7qX4zR8wN1vB6cT3yL5jH0dF8gSa9K2mP7qX4zR8wN1"}';
    const asset = 'chunk-a9K2mP7qX4zR8wN1vB6cT3yL5jH0dF8gS.js';
    const filePath = 'C:\\Users\\dev\\assets\\bundle-a9K2mP7qX4zR8wN1vB6cT3yL5jH0dF8gS.mjs';
    const ident = 'renderWebGL2StarfieldLayer1920x1080Buffer';
    const bigBlob = 'a9K2mP7qX4zR8wN1vB6cT3yL5jH0dF8g'.repeat(10);
    const hexDigest = '0123456789abcdef0123456789ABCDEF0123456789abcdef0123456789ABCDEF';

    for (const sample of [imgUrl, fontUrl, sriHtml, sriJson, asset, filePath, ident, bigBlob, hexDigest]) {
      const res = fw.scrub(sample);
      assert.equal(res.redactedCount, 0, `Unexpected redaction for: ${sample.slice(0, 60)}`);
      assert.equal(res.sanitizedText, sample);
    }
  });

  it('still redacts vault secrets in data URLs, new provider prefixes, PEM keys, and secret-context tokens', () => {
    const fw = new DlpSecretFirewall();
    const vaultSecret = 'mtx_vault_secret_value_12345678';
    fw.registerSecret('v1', vaultSecret);
    assert.equal(fw.scrub(`data:text/plain;base64,${Buffer.from(vaultSecret, 'utf8').toString('base64')}`).redactedCount, 1);
    assert.equal(fw.scrub(`C:\\tmp\\${vaultSecret}`).redactedCount, 1);

    const gho = `gho_${'a1B2c3D4e5F6g7H8i9J0k1L2'}`;
    const ghPat = `github_pat_${'a1B2c3D4e5F6g7H8i9J0k1L2M3'}`;
    const stripe = `sk_live_${'a1B2c3D4e5F6g7H8i9J0k1L2'}`;
    const slack = `xoxb-${'1234567890-a1B2c3D4e5F6g7H8'}`;
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAsecret\n-----END RSA PRIVATE KEY-----';
    const bigBearer = `Authorization: Bearer ${'a9K2mP7qX4zR8wN1vB6cT3yL5jH0dF8g'.repeat(10)}`;
    const queryLeak = `https://example.com/?api_key=AIza${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r'}`;

    for (const leaked of [gho, ghPat, stripe, slack, pem, bigBearer, queryLeak]) {
      assert.ok(fw.scrub(leaked).redactedCount >= 1, `Expected redaction for: ${leaked.slice(0, 40)}`);
    }
  });

  it('catches unlisted vendor secrets via context detection, JWTs, and dev prefixes without flagging placeholders', () => {
    const fw = new DlpSecretFirewall();
    const hexKey = '9f86d081884c7d659a2feaa0c55ad015';
    assert.equal(fw.scrub(`MY_CUSTOM_API_KEY=${hexKey}`).sanitizedText, `MY_CUSTOM_API_KEY=${DLP_REDACTION_PLACEHOLDER}`);
    assert.equal(fw.scrub('{"webhookSecret": "whsec_9a8b7c6d5e4f3a2b"}').sanitizedText, `{"webhookSecret": "${DLP_REDACTION_PLACEHOLDER}"}`);
    assert.equal(fw.scrub(`x-api-key: ${hexKey}`).sanitizedText, `x-api-key: ${DLP_REDACTION_PLACEHOLDER}`);
    assert.equal(fw.scrub(`Authorization: Bearer ${hexKey}`).sanitizedText, `Authorization: Bearer ${DLP_REDACTION_PLACEHOLDER}`);
    assert.equal(fw.scrub(`https://api.example.com/v1?api_key=${hexKey}`).sanitizedText, `https://api.example.com/v1?api_key=${DLP_REDACTION_PLACEHOLDER}`);

    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.a9K2mP7qX4zR8wN1vB6cT3';
    const devTokens = [
      jwt,
      `hf_${'a1B2c3D4e5F6g7H8i9J0k1L2'}`,
      `npm_${'a1B2c3D4e5F6g7H8i9J0k1L2'}`,
      `pypi-${'a1B2c3D4e5F6g7H8i9J0k1L2'}`,
      `glpat-${'a1B2c3D4e5F6g7H8i9J0k1L2'}`,
      `sbp_${'a1B2c3D4e5F6g7H8i9J0k1L2'}`,
      `pplx-${'a1B2c3D4e5F6g7H8i9J0k1L2'}`,
      `SG.${'a1B2c3D4e5F6g7H8i9'}.${'a1B2c3D4e5F6g7H8i9J0k1L2'}`,
    ];
    for (const tok of devTokens) {
      assert.ok(fw.scrub(tok).redactedCount >= 1, `Expected redaction for: ${tok.slice(0, 16)}`);
    }

    for (const benign of [
      'API_KEY=your_api_key_here_12345',
      '{"token": "authentication_required_error"}',
      'SECRET_PATH=/var/run/secrets/app_token_file',
    ]) {
      assert.equal(fw.scrub(benign).redactedCount, 0, `Unexpected redaction for: ${benign}`);
    }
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
