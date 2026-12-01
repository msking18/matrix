/**
 * @fileoverview Unit tests for LocalGatewayProxy (`127.0.0.1:11435`) and clean CLI env injection (F-14).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { DlpSecretFirewall, EphemeralTokenManager } from '../../security-vault/src/index.ts';
import { LocalGatewayProxy, buildTerminalProxyEnv } from '../src/index.ts';

test('LocalGatewayProxy: authenticates ephemeral CLI tokens, blocks browser CSRF, scrubs DLP & meters turns', async () => {
  const tokenManager = new EphemeralTokenManager();
  const dlp = new DlpSecretFirewall();
  dlp.registerSecret('k-ant', 'sk-ant-real-key-9988776655');

  const grant = tokenManager.issueToken({ pid: 4242, apiKeyId: 'k-ant', conversationNodeId: 'node-cli-7' });
  const env = buildTerminalProxyEnv({ ephemeralToken: grant.token, conversationNodeId: 'node-cli-7' });
  assert.equal(env.OPENAI_BASE_URL, 'http://127.0.0.1:11435/v1');
  assert.equal(env.OPENAI_API_KEY, grant.token);
  assert.equal(env.OPENAI_API_KEY.includes('sk-ant-real'), false);

  const metered: Array<{ nodeId: string; apiKeyId: string; tokens: number }> = [];
  const proxy = new LocalGatewayProxy({
    tokenManager,
    dlpFirewall: dlp,
    executeTurn: async ({ request }) => ({
      provider: 'anthropic',
      response: {
        content: `Echo: ${request.messages[0]?.content ?? ''}`,
        toolCalls: [],
        usage: {
          requestedModelId: request.modelId, resolvedModelId: 'claude-sonnet-4',
          inputTokens: 20, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0,
          reasoningTokens: 0, totalTokens: 30, exactCostUsd: 0.0002, latencyMs: 12,
          timeToFirstTokenMs: 5, wasProviderSwapped: false,
        },
      },
    }),
    onPassthroughUsage: (evt) => {
      metered.push({ nodeId: evt.grant.conversationNodeId, apiKeyId: evt.grant.apiKeyId, tokens: evt.usage.totalTokens });
    },
  });

  const csrfRejected = await proxy.handleRequest({
    method: 'POST', path: '/v1/messages',
    headers: { host: '127.0.0.1:11435', origin: 'https://evil.example', 'x-api-key': grant.token },
    body: { model: 'claude-sonnet-4', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(csrfRejected.statusCode, 403);

  const okRes = await proxy.handleRequest({
    method: 'POST', path: '/v1/chat/completions',
    headers: { host: '127.0.0.1:11435', authorization: `Bearer ${grant.token}` },
    body: { model: 'claude-sonnet-4', messages: [{ role: 'user', content: 'Key is sk-ant-real-key-9988776655' }] },
  });
  assert.equal(okRes.statusCode, 200);
  const choiceContent = (okRes.body as { choices: Array<{ message: { content: string } }> }).choices[0]?.message.content;
  assert.equal(choiceContent, 'Echo: Key is [REDACTED_MATRIX_SECRET]');
  assert.deepEqual(metered, [{ nodeId: 'node-cli-7', apiKeyId: 'k-ant', tokens: 30 }]);
});

test('LocalGatewayProxy: scrubs outbound secrets, handles non-fatal metering & formats turn errors', async () => {
  const tokenManager = new EphemeralTokenManager();
  const dlp = new DlpSecretFirewall();
  dlp.registerSecret('k-ant', 'sk-ant-real-key-9988776655');
  const grant = tokenManager.issueToken({ pid: 4243, apiKeyId: 'k-ant', conversationNodeId: 'node-cli-8' });

  const scrubbedProxy = new LocalGatewayProxy({
    tokenManager,
    dlpFirewall: dlp,
    executeTurn: async () => ({
      provider: 'anthropic',
      response: {
        content: 'Leaked sk-ant-real-key-9988776655',
        reasoningContent: 'Thought sk-ant-real-key-9988776655',
        toolCalls: [],
        usage: {
          requestedModelId: 'claude-sonnet-4', resolvedModelId: 'claude-sonnet-4',
          inputTokens: 10, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0,
          reasoningTokens: 0, totalTokens: 15, exactCostUsd: 0, latencyMs: 5,
          timeToFirstTokenMs: 5, wasProviderSwapped: false,
        },
      },
    }),
    onPassthroughUsage: () => { throw new Error('metering sqlite busy'); },
  });

  const okRes = await scrubbedProxy.handleRequest({
    method: 'POST', path: '/v1/messages',
    headers: { host: '127.0.0.1:11435', 'x-api-key': grant.token },
    body: { model: 'claude-sonnet-4', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(okRes.statusCode, 200);
  const textBlock = (okRes.body as { content: Array<{ text: string }> }).content[0]?.text;
  assert.equal(textBlock, 'Leaked [REDACTED_MATRIX_SECRET]');

  const failingProxy = new LocalGatewayProxy({
    tokenManager,
    dlpFirewall: dlp,
    executeTurn: async () => { throw new Error('upstream down'); },
  });
  const errRes = await failingProxy.handleRequest({
    method: 'POST', path: '/v1/chat/completions',
    headers: { host: '127.0.0.1:11435', authorization: `Bearer ${grant.token}` },
    body: { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(errRes.statusCode, 502);
  assert.deepEqual(errRes.body, { error: { message: 'upstream down' } });
});
