/** @fileoverview Unit tests for concise API error formatting (`error-formatter.js`). */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatApiError } from '../src/ui/components/core/error-formatter.js';

describe('formatApiError', () => {
  it('condenses verbose Gemini HTTP 429 Free Tier RESOURCE_EXHAUSTED JSON into 1 concise line', () => {
    const raw = `gemini HTTP 429: ${JSON.stringify({
      error: {
        code: 429,
        message: 'You exceeded your current quota, please check your plan and billing details.\n* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_input_token_count, limit: 0, model: gemini-4-argon.\nPlease retry in 19h8m23.048394017s.',
        status: 'RESOURCE_EXHAUSTED',
        details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure' }],
      },
    }, null, 2)}`;
    const res = formatApiError(raw, { provider: 'gemini', modelId: 'gemini-4-argon' });
    assert.equal(res.summary, 'Gemini quota unavailable for gemini-4-argon (HTTP 429) — Free Tier has no quota for this model. Switch models or check billing.');
    assert.equal(res.summary.includes('{'), false);
    assert.equal(res.summary.includes('googleapis.com'), false);
    assert.ok(res.detail?.includes('RESOURCE_EXHAUSTED'));
  });

  it('condenses Gemini 503, Groq 429 TPM with retry hint, 401 auth, and plain errors', () => {
    const g503 = formatApiError('gemini HTTP 503: {"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}', { provider: 'gemini' });
    assert.equal(g503.summary, 'Gemini is temporarily overloaded (HTTP 503) — Try again shortly or switch models.');

    const groq429 = formatApiError('groq HTTP 429: {"error":{"message":"Rate limit reached for model `openai/gpt-oss-120b` on tokens per minute (TPM): Limit 8000. Please try again in 472.5ms.","type":"tokens"}}', { provider: 'groq', modelId: 'openai/gpt-oss-120b' });
    assert.equal(groq429.summary, 'Groq rate limit reached for openai/gpt-oss-120b (HTTP 429) — Too many requests or tokens per minute. Retry in <1s.');

    const auth = formatApiError('openai HTTP 401: {"error":{"message":"Incorrect API key provided"}}', { provider: 'openai' });
    assert.equal(auth.summary, 'OpenAI authentication failed (HTTP 401) — Check your API key in Vault (Ctrl+4).');

    const plain = formatApiError('Prompt must be a non-empty string.');
    assert.equal(plain.summary, 'Prompt must be a non-empty string.');
    assert.equal(plain.detail, undefined);

    const groq413 = formatApiError('groq HTTP 413: {"error":{"message":"Request too large for model `openai/gpt-oss-20b` in organization `org_123` service tier `on_demand` on tokens per minute (TPM): Limit 8000, Requested 9494, please reduce your message size and try again.","type":"tokens","code":"rate_limit_exceeded"}}', { provider: 'groq', modelId: 'openai/gpt-oss-20b' });
    assert.equal(groq413.summary, 'Groq request too large for openai/gpt-oss-20b (HTTP 413) — Sent 9494 tokens, exceeding the 8000 TPM limit. Start a new chat or switch models.');
    assert.equal(groq413.summary.includes('org_123'), false);
    assert.equal(groq413.summary.includes('Limit 80'), false);
  });
});
