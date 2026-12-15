import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  fetchJson,
  GatewayHttpError,
  isRetryableGatewayError,
} from '../../../packages/llm-gateway/src/adapters/adapter-utils.ts';
import { buildOpenRouterPayload } from '../../../packages/llm-gateway/src/adapters/openrouter-mappers.ts';
import { tryRecoverStreamError } from '../src/server/turns/turn-finalizer.helper.ts';
import { applySettingsPatch, DEFAULT_MATRIX_SETTINGS } from '../src/server/registry/matrix-settings.helper.ts';

describe('MX-121: Transient retries & OpenRouter fallback routing', () => {
  it('retries transient 429/503/network errors in fetchJson and does not retry 401', async () => {
    let calls = 0;
    const flakyFetch = (async () => {
      calls += 1;
      if (calls === 1) return { ok: false, status: 503, statusText: 'Unavailable', headers: new Headers(), text: async () => 'busy' } as unknown as Response;
      if (calls === 2) throw new Error('ECONNRESET');
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({ ok: true }) } as unknown as Response;
    }) as typeof fetch;

    const res = await fetchJson<{ ok: boolean }>(flakyFetch, 'https://api.example.com/v1/test', { method: 'GET' }, 'openai', 5_000, 2);
    assert.equal(res.data.ok, true);
    assert.equal(calls, 3);

    let authCalls = 0;
    const authFailFetch = (async () => {
      authCalls += 1;
      return { ok: false, status: 401, statusText: 'Unauthorized', headers: new Headers(), text: async () => 'bad key' } as unknown as Response;
    }) as typeof fetch;
    await assert.rejects(
      () => fetchJson(authFailFetch, 'https://api.example.com/v1/test', { method: 'GET' }, 'openai', 5_000, 2),
      GatewayHttpError,
    );
    assert.equal(authCalls, 1);
  });

  it('retries transient stream errors before output is emitted and stops once output starts', () => {
    assert.equal(isRetryableGatewayError(new GatewayHttpError('rate limit', 429)), true);
    assert.equal(isRetryableGatewayError(new Error('socket hang up')), true);
    assert.equal(isRetryableGatewayError(new GatewayHttpError('bad request', 400, { retryable: false })), false);

    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const rec = tryRecoverStreamError({
      err: new GatewayHttpError('overloaded', 503),
      attempt: 0,
      hasOutput: false,
      input: { mode: 'project', nodeId: 'n1', prompt: 'hi' },
      history: [],
      messages: [{ role: 'user', content: 'hi' }],
      msgDeps: {},
      emit: (type, payload) => events.push({ type, payload }),
    });
    assert.equal(rec.retry, true);
    assert.equal(rec.delayMs, 500);
    assert.equal(events[0]?.payload?.state, 'TRANSIENT_ERROR_RETRY');

    const afterOut = tryRecoverStreamError({
      err: new GatewayHttpError('overloaded', 503),
      attempt: 0,
      hasOutput: true,
      input: { mode: 'project', nodeId: 'n1', prompt: 'hi' },
      history: [],
      messages: [{ role: 'user', content: 'hi' }],
      msgDeps: {},
      emit: () => undefined,
    });
    assert.equal(afterOut.retry, false);
  });

  it('respects apiRetryEnabled and apiMaxRetries (0-10) settings in applySettingsPatch & tryRecoverStreamError', () => {
    const disabled = applySettingsPatch(DEFAULT_MATRIX_SETTINGS, { apiRetryEnabled: false, apiMaxRetries: 10 }, true);
    assert.equal(disabled.apiRetryEnabled, false);
    assert.equal(disabled.apiMaxRetries, 10);
    assert.throws(() => applySettingsPatch(DEFAULT_MATRIX_SETTINGS, { apiMaxRetries: 11 }, true), /apiMaxRetries/);

    const noRetry = tryRecoverStreamError({
      err: new GatewayHttpError('overloaded', 503),
      attempt: 0,
      hasOutput: false,
      maxTransientRetries: 0,
      input: { mode: 'project', nodeId: 'n1', prompt: 'hi' },
      history: [],
      messages: [{ role: 'user', content: 'hi' }],
      msgDeps: {},
      emit: () => undefined,
    });
    assert.equal(noRetry.retry, false);

    const fifthRetry = tryRecoverStreamError({
      err: new GatewayHttpError('overloaded', 503),
      attempt: 4,
      hasOutput: false,
      maxTransientRetries: 5,
      input: { mode: 'project', nodeId: 'n1', prompt: 'hi' },
      history: [],
      messages: [{ role: 'user', content: 'hi' }],
      msgDeps: {},
      emit: () => undefined,
    });
    assert.equal(fifthRetry.retry, true);

    const stopAtLimit = tryRecoverStreamError({
      err: new GatewayHttpError('overloaded', 503),
      attempt: 5,
      hasOutput: false,
      maxTransientRetries: 5,
      input: { mode: 'project', nodeId: 'n1', prompt: 'hi' },
      history: [],
      messages: [{ role: 'user', content: 'hi' }],
      msgDeps: {},
      emit: () => undefined,
    });
    assert.equal(stopAtLimit.retry, false);
  });

  it('builds OpenRouter fallback models[] and provider.order / allow_fallbacks routing payload', () => {
    const payload = buildOpenRouterPayload({
      modelId: 'anthropic/claude-sonnet-5-5',
      fallbackModels: ['google/gemini-2.5-pro', 'openai/gpt-5'],
      openRouterProviderPrefs: { order: ['Anthropic', 'Google'], allowFallbacks: true },
      role: 'coder',
      messages: [{ role: 'user', content: 'hello' }],
    });
    assert.deepEqual(payload.models, ['anthropic/claude-sonnet-5-5', 'google/gemini-2.5-pro', 'openai/gpt-5']);
    assert.deepEqual(payload.provider, { order: ['Anthropic', 'Google'], allow_fallbacks: true });
  });
});
