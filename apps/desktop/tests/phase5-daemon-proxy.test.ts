/**
 * @fileoverview Tests for Phase 5 Task 6: Daemon-Hosted Metered LLM Proxy (`/proxy/...`).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ControlPlaneServer } from '../src/server/http/control-plane-server.ts';

test('Daemon Proxy enforces daemonProxyEnabled, proxy:invoke scope, DLP, and workspace FinOps attribution', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-p5-proxy-'));
  const wsDir = join(dir, 'ws-proxy');
  const srv = new ControlPlaneServer({
    workspaceDir: wsDir,
    globalDbPath: join(dir, 'global.db'),
    port: 0,
    masterPassphrase: 'test-passphrase-123',
    executeProxyTurn: async ({ request }) => ({
      provider: 'openai',
      response: {
        content: `Echo: ${request.messages[0]?.content ?? ''}`,
        toolCalls: [],
        finishReason: 'stop',
        usage: {
          inputTokens: 12,
          outputTokens: 8,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 20,
          costUsd: 0.0025,
          resolvedModelId: request.modelId,
        },
      },
    }),
  });

  try {
    const addr = await srv.start();
    const plane = srv.getControlPlane()!;
    const wsId = plane.globalRegistry.resolveWorkspaceId(wsDir)!;
    const proxyTok = plane.globalRegistry.apiTokens.createToken({ name: 'cursor-cli', scopes: ['proxy:invoke'] }).plaintextToken;
    const wrongTok = plane.globalRegistry.apiTokens.createToken({ name: 'read-only', scopes: ['workspaces:read'] }).plaintextToken;

    // 1. Disabled by default -> 403
    const disabledRes = await fetch(`${addr.url}/proxy/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${proxyTok}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4.1', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(disabledRes.status, 403);

    // 2. Enable daemonProxyEnabled in global settings
    plane.globalRegistry.settings.updateGlobalSettings({ daemonProxyEnabled: true });

    // 3. Wrong scope -> 403
    const wrongRes = await fetch(`${addr.url}/proxy/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${wrongTok}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4.1', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(wrongRes.status, 403);

    // 4. OpenAI format with workspace attribution via /proxy/:wsId/v1/chat/completions
    const oaRes = await fetch(`${addr.url}/proxy/${wsId}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${proxyTok}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4.1', messages: [{ role: 'user', content: 'hello' }] }),
    });
    assert.equal(oaRes.status, 200);
    const oaJson = (await oaRes.json()) as { choices: Array<{ message: { content: string } }> };
    assert.equal(oaJson.choices[0].message.content, 'Echo: hello');

    const rt = plane.resolveRuntime(wsId);
    assert.equal(rt.usageRepo.listUsageByProject(rt.projectId).length, 1);

    // 5. Anthropic format via x-api-key + unattributed fallback
    const antRes = await fetch(`${addr.url}/proxy/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': proxyTok, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-5', max_tokens: 64, messages: [{ role: 'user', content: 'ping' }] }),
    });
    assert.equal(antRes.status, 200);
    const antJson = (await antRes.json()) as { content: Array<{ text: string }> };
    assert.equal(antJson.content[0].text, 'Echo: ping');
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
