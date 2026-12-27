/**
 * @fileoverview Unit tests for AUTH_FAILED API key handling, error formatting,
 * SmartRouter auth failover, quota blocking, and turn-level backup-key switching.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ApiKeyRecord, LLMChatRequest, LLMChatResponse, LLMProviderAdapter } from '../../shared-types/src/index.ts';
import { evaluateKeyQuota } from '../../metering/src/index.ts';
import { formatApiError, GatewayHttpError, isAuthGatewayError, SmartRouter } from '../src/index.ts';
import { VaultEnclave } from '../../security-vault/src/index.ts';
import { ApiKeysRepository, applyMigrations, MatrixDatabase } from '../../storage/src/index.ts';
import { updateOrDeleteVaultKey } from '../../../apps/desktop/src/server/workspace/bootstrap-helpers.ts';
import { tryRecoverStreamError } from '../../../apps/desktop/src/server/turns/turn-finalizer.helper.ts';

function makeKey(overrides: Partial<ApiKeyRecord> = {}): ApiKeyRecord {
  return {
    id: 'k-primary',
    provider: 'anthropic',
    label: 'Primary',
    encryptedKey: new Uint8Array([1]),
    keyHint: '...1111',
    alertThresholdPct: 0.8,
    hardStopOnLimit: true,
    isFreeTier: false,
    status: 'ACTIVE',
    createdAt: '2026-12-27T00:00:00.000Z',
    ...overrides,
  };
}

test('formatApiError mentions Keys (Ctrl+7) and expiry/revocation on 401/403', () => {
  const err401 = formatApiError('Anthropic HTTP 401: invalid_api_key', { provider: 'anthropic', modelId: 'claude-sonnet-4-5' });
  assert.match(err401.summary, /Keys \(Ctrl\+7\)/);
  assert.match(err401.summary, /expired|revoked/i);
  assert.doesNotMatch(err401.summary, /Ctrl\+4/);

  const err403 = formatApiError('Gemini HTTP 403: forbidden', { provider: 'gemini' });
  assert.match(err403.summary, /Keys \(Ctrl\+7\)/);
});

test('isAuthGatewayError detects 401/403 and expired key errors without matching 429/500', () => {
  assert.equal(isAuthGatewayError(new GatewayHttpError('unauthorized', 401, { retryable: false })), true);
  assert.equal(isAuthGatewayError(new GatewayHttpError('forbidden', 403, { retryable: false })), true);
  assert.equal(isAuthGatewayError(new Error('API key has expired')), true);
  assert.equal(isAuthGatewayError(new Error('HTTP 401 invalid_api_key')), true);
  assert.equal(isAuthGatewayError(new GatewayHttpError('rate limit', 429, { retryable: true })), false);
  assert.equal(isAuthGatewayError(new GatewayHttpError('server error', 500, { retryable: true })), false);
});

test('SmartRouter calls onKeyAuthFailed on 401 and fails over to backup route', async () => {
  const marked: string[] = [];
  const adapter: LLMProviderAdapter = {
    providerId: 'anthropic',
    discoverModels: async () => [],
    chat: async (_req: LLMChatRequest, apiKeyId: string | null): Promise<LLMChatResponse> => {
      if (apiKeyId === 'k-bad') throw new GatewayHttpError('Invalid API key', 401, { retryable: false });
      return {
        modelId: 'claude-sonnet-4-5',
        content: 'ok-from-backup',
        usage: { inputTokens: 1, outputTokens: 1, cachedReadTokens: 0, reasoningTokens: 0 },
        latencyMs: 5,
      };
    },
    async *chatStream() {},
  };

  const router = new SmartRouter({
    adapters: { anthropic: adapter },
    roleRoutes: {
      coder: [
        { provider: 'anthropic', modelId: 'claude-sonnet-4-5', apiKeyId: 'k-bad' },
        { provider: 'anthropic', modelId: 'claude-sonnet-4-5', apiKeyId: 'k-good' },
      ],
    },
    onKeyAuthFailed: (id) => { marked.push(id); },
  });

  const res = await router.routeChat({ role: 'coder', messages: [{ role: 'user', content: 'hi' }] });
  assert.deepEqual(marked, ['k-bad']);
  assert.equal(res.routeTaken.apiKeyId, 'k-good');
  assert.equal(res.response.content, 'ok-from-backup');
  assert.equal(res.failoverEvents.length, 1);
  assert.equal(res.failoverEvents[0].statusCode, 401);
});

test('evaluateKeyQuota blocks AUTH_FAILED keys from dispatch', () => {
  const report = evaluateKeyQuota(makeKey({ status: 'AUTH_FAILED' }), {
    dailySpendUsd: 0,
    monthlySpendUsd: 0,
    dailyTokens: 0,
    monthlyTokens: 0,
    rolling7DayDailyAvgUsd: 0,
  });
  assert.equal(report.allowed, false);
  assert.match(report.reason ?? '', /AUTH_FAILED/);
});

test('tryRecoverStreamError marks failing key AUTH_FAILED and switches to ACTIVE backup key', () => {
  const keys: ApiKeyRecord[] = [
    makeKey({ id: 'k-1', status: 'ACTIVE' }),
    makeKey({ id: 'k-2', label: 'Backup', status: 'ACTIVE' }),
  ];
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const keysRepo = {
    listKeys: () => keys,
    updateKeyStatus: (id: string, status: ApiKeyRecord['status']) => {
      const k = keys.find((x) => x.id === id);
      if (k) k.status = status;
    },
  };

  const rec = tryRecoverStreamError({
    err: new GatewayHttpError('HTTP 401: expired', 401, { retryable: false }),
    attempt: 0,
    hasOutput: false,
    apiKeyId: 'k-1',
    provider: 'anthropic',
    keysRepo,
    input: { mode: 'quick_chat', prompt: 'hello' },
    history: [],
    messages: [],
    msgDeps: {} as never,
    emit: (type, payload) => { events.push({ type, payload }); },
  });

  assert.equal(keys[0].status, 'AUTH_FAILED');
  assert.equal(rec.retry, true);
  assert.equal(rec.nextApiKeyId, 'k-2');
  assert.equal(events[0]?.payload.state, 'API_KEY_AUTH_FAILOVER');

  // With no active backup key left, marks AUTH_FAILED and stops retrying
  const rec2 = tryRecoverStreamError({
    err: new GatewayHttpError('HTTP 401: revoked', 401, { retryable: false }),
    attempt: 0,
    hasOutput: false,
    apiKeyId: 'k-2',
    provider: 'anthropic',
    keysRepo,
    input: { mode: 'quick_chat', prompt: 'hello' },
    history: [],
    messages: [],
    msgDeps: {} as never,
    emit: () => {},
  });

  assert.equal(keys[1].status, 'AUTH_FAILED');
  assert.equal(rec2.retry, false);
  assert.equal(rec2.nextApiKeyId, undefined);
});

test('updateOrDeleteVaultKey replaces secret write-only, updates keyHint, and resets AUTH_FAILED to ACTIVE', async () => {
  const db = new MatrixDatabase(':memory:');
  applyMigrations(db);
  const repo = new ApiKeysRepository(db);
  const enclave = new VaultEnclave('test-passphrase-rotate');
  try {
    repo.upsertKey(makeKey({
      id: 'k-rot',
      provider: 'gemini',
      label: 'Primary Gemini',
      encryptedKey: enclave.encryptSecret('AIza-old-bad-1111'),
      keyHint: '...1111',
      dailyBudgetUsd: 5,
      status: 'AUTH_FAILED',
    }));
    const res = updateOrDeleteVaultKey(db, repo, 'update', { id: 'k-rot', plaintextKey: '  AIza-new-good-9999  ' }, enclave);
    assert.equal(res.updated, true);
    assert.equal(res.secretReplaced, true);
    assert.equal(res.status, 'ACTIVE');
    const updated = repo.getKeyById('k-rot');
    assert.ok(updated);
    assert.equal(updated.label, 'Primary Gemini');
    assert.equal(updated.dailyBudgetUsd, 5);
    assert.equal(updated.status, 'ACTIVE');
    assert.equal(updated.keyHint, '...9999');
    const decrypted = await enclave.withEphemeralSecret(updated.encryptedKey, (buf) => buf.toString('utf8'));
    assert.equal(decrypted, 'AIza-new-good-9999');
  } finally {
    enclave.destroy();
    db.close();
  }
});
