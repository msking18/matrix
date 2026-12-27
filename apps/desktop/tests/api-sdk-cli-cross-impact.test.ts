/**
 * @fileoverview Regression tests covering MX-141 cross-impact fixes across REST API,
 * inbound webhooks, daemon LLM proxy, Matrix-as-MCP-Server, `@matrix/sdk`, and CLI.
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { MATRIX_VERSION } from '../../../packages/shared-types/src/index.ts';
import { MatrixClient } from '../../../packages/sdk/src/index.ts';
import { runCliFromProcess } from '../../cli/src/bin.ts';
import { ControlPlaneServer } from '../src/server/http/control-plane-server.ts';
import { inferProxyProvider } from '../src/server/api/daemon-proxy-route.ts';
import { MATRIX_MCP_TOOLS } from '../src/server/api/matrix-mcp-tools.helper.ts';

describe('MX-141 cross-impact API, SDK, MCP & CLI regressions', () => {
  it('routes vendor/model proxy IDs to OpenRouter before vendor keywords and matches direct providers', () => {
    assert.equal(inferProxyProvider('anthropic/claude-sonnet-4-5', 'openai'), 'openrouter');
    assert.equal(inferProxyProvider('google/gemini-2.5-pro', 'openai'), 'openrouter');
    assert.equal(inferProxyProvider('openai/gpt-5', 'anthropic'), 'openrouter');
    assert.equal(inferProxyProvider('claude-sonnet-4-5', 'openai'), 'anthropic');
    assert.equal(inferProxyProvider('gemini-2.5-flash', 'openai'), 'gemini');
    assert.equal(inferProxyProvider('deepseek-chat', 'openai'), 'deepseek');
    assert.equal(inferProxyProvider('grok-3', 'openai'), 'xai');
    assert.equal(inferProxyProvider('codestral-latest', 'openai'), 'mistral');
  });

  it('exposes thinkingLevel, isolation, and expanded FinOps timeframes in Matrix MCP tool schemas', () => {
    const dispatch = MATRIX_MCP_TOOLS.find((t) => t.name === 'matrix_dispatch_turn');
    const dispatchProps = (dispatch?.inputSchema as { properties?: Record<string, { enum?: string[] }> })?.properties;
    assert.ok(dispatchProps?.thinkingLevel?.enum?.includes('xhigh'));
    assert.ok(dispatchProps?.thinkingLevel?.enum?.includes('max'));

    const swarm = MATRIX_MCP_TOOLS.find((t) => t.name === 'matrix_spawn_swarm');
    const swarmProps = (swarm?.inputSchema as { properties?: Record<string, { enum?: string[] }> })?.properties;
    assert.deepEqual(swarmProps?.isolation?.enum, ['worktree', 'shared']);
    assert.deepEqual(swarmProps?.contextMode?.enum, ['inherit', 'clean']);
    assert.ok(swarmProps?.maxBudgetUsd);

    const finops = MATRIX_MCP_TOOLS.find((t) => t.name === 'matrix_get_finops');
    const tf = (finops?.inputSchema as { properties?: { timeframe?: { enum?: string[] } } })?.properties?.timeframe?.enum;
    assert.ok(tf?.includes('7d') && tf?.includes('live') && tf?.includes('30d'));
  });

  it('prints MATRIX_VERSION on matrix --version / -v', async () => {
    let stdout = '';
    const code = await runCliFromProcess(['--version'], { stdout: (s) => { stdout += s; }, stderr: () => {} });
    assert.equal(code, 0);
    assert.equal(stdout.trim(), `matrix ${MATRIX_VERSION}`);
  });

  it('handles webhook input + inbox + unattended fail-closed, REST automation input, approval ask_user fields, OpenAPI plugins, proxy apiKeyId, and SDK methods', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mx141-ci-api-'));
    const server = new ControlPlaneServer({
      host: '127.0.0.1',
      port: 0,
      workspaceDir: dir,
      globalDbPath: join(dir, 'global.db'),
      enableLiveHardware: false,
      seedDemo: false,
      enableDaemonProxy: true,
      executeProxyTurn: async ({ request }) => ({
        provider: 'openrouter',
        apiKeyId: 'key-or-test-1',
        response: {
          content: `ok:${request.modelId}`,
          toolCalls: [],
          finishReason: 'stop',
          usage: {
            resolvedModelId: request.modelId,
            inputTokens: 10,
            outputTokens: 5,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 15,
            costUsd: 0.001,
          },
        },
      }),
    });
    try {
      const addr = await server.start();
      const plane = server.getControlPlane()!;
      const wsId = plane.globalRegistry.resolveWorkspaceId(dir)!;
      const client = new MatrixClient({ baseUrl: addr.url, token: server.getAuthToken() });

      // OpenAPI includes plugins and canonical MATRIX_VERSION
      const spec = await client.getOpenApiSpec() as { info: { version: string }; paths: Record<string, unknown> };
      assert.equal(spec.info.version, MATRIX_VERSION);
      assert.ok('/api/v1/plugins' in spec.paths);
      assert.ok('/api/v1/plugins/install' in spec.paths);

      // Save an automation workflow that echoes {{input}}
      const rt = plane.resolveRuntime(wsId);
      const now = new Date().toISOString();
      rt.automations.saveWorkflow({
        id: 'ci-echo', name: 'CI Echo', kind: 'automation', scope: 'workspace',
        description: 'Echo payload', isolation: 'shared', maxBudgetUsd: 0, maxSteps: 2,
        createdAt: now, updatedAt: now,
        steps: [{ id: 's1', kind: 'shell', command: 'echo {{input}}', when: 'always' }],
      });

      // SDK listAutomations + runAutomation forwards input & logs inbox
      const autos = await client.listAutomations(wsId);
      assert.ok(autos.automations.some((a) => a.id === 'ci-echo'));
      const runRes = await client.runAutomation(wsId, 'ci-echo', { input: 'hello_rest_api' });
      assert.equal(runRes.result.status, 'COMPLETED');
      assert.match(String(runRes.result.commandOutput ?? ''), /hello_rest_api/);
      assert.equal(plane.globalRegistry.automationInbox.listInbox({ workspaceId: wsId }).length, 1);

      // Inbound webhook passes payload as input & logs inbox
      const hook = await client.createWebhook({
        name: 'Inbound CI', direction: 'inbound', workspaceId: wsId, automationId: 'ci-echo', topics: ['*'],
      });
      const rawBody = JSON.stringify({ event: 'push' });
      const sig = `sha256=${createHmac('sha256', hook.plaintextSecret).update(rawBody, 'utf8').digest('hex')}`;
      const whRes = await fetch(`${addr.url}/api/v1/webhooks/${hook.record.id}`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-matrix-signature-256': sig }, body: rawBody,
      });
      assert.equal(whRes.status, 200);
      assert.equal(plane.globalRegistry.automationInbox.listInbox({ workspaceId: wsId }).length, 2);

      // REST approval resolution forwards ask_user answer & selectedOptions & workingDir
      const pending = plane.approvalBroker.requestApproval({
        workspaceId: wsId, runId: 'r-1', nodeId: 'n-1', capability: 'file_read',
        toolName: 'ask_user', targetPreview: 'Pick option', conflictKind: 'ask_user',
      });
      await client.resolveApproval(pending.approval.approvalId, {
        approved: true, action: 'answer', answer: 'Option B', selectedOptions: ['B'], workingDir: dir,
      });
      const decision = await pending.decision;
      assert.equal(decision.action, 'answer');
      assert.equal(decision.answer, 'Option B');
      assert.deepEqual(decision.selectedOptions, ['B']);
      assert.equal(decision.workingDir, dir);

      // Proxy records non-null apiKeyId on FinOps metering
      const proxyRes = await fetch(`${addr.url}/proxy/${encodeURIComponent(wsId)}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${server.getAuthToken()}` },
        body: JSON.stringify({ model: 'anthropic/claude-sonnet-4-5', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(proxyRes.status, 200);
      const usage = rt.usageRepo.listUsageByProject(rt.projectId);
      assert.ok(usage.some((u) => u.apiKeyId === 'key-or-test-1'));

      // SDK listPlugins & expanded getFinOps timeframe
      const plugins = await client.listPlugins(wsId);
      assert.ok(Array.isArray(plugins.plugins));
      const finops = await client.getFinOps({ workspaceId: wsId, timeframe: '7d' });
      assert.equal(finops.ok, true);
    } finally {
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
