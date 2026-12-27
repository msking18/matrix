/**
 * @fileoverview Tests for Phase 5 Task 5: Vault-encrypted WebhooksStore, HMAC inbound triggers, and outbound dispatcher.
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ControlPlaneServer } from '../src/server/http/control-plane-server.ts';

test('Webhooks support Vault-sealed secrets, HMAC inbound triggers, and signed outbound dispatch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-p5-wh-'));
  const wsDir = join(dir, 'ws-wh');
  const srv = new ControlPlaneServer({ workspaceDir: wsDir, globalDbPath: join(dir, 'global.db'), port: 0, masterPassphrase: 'test-passphrase-123' });

  try {
    const addr = await srv.start();
    const sessionTok = srv.getAuthToken();
    const plane = srv.getControlPlane()!;
    const wsId = plane.globalRegistry.resolveWorkspaceId(wsDir)!;
    const rt = plane.resolveRuntime(wsId);

    const macro = rt.automations.createAutomation({
      title: 'Version Check',
      kind: 'MACRO',
      commandOrPrompt: 'node --version',
    });

    // 1. Create inbound webhook via session-only POST /api/v1/webhooks
    const inRes = await fetch(`${addr.url}/api/v1/webhooks`, {
      method: 'POST',
      headers: { authorization: `Bearer ${sessionTok}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'gh-push', direction: 'inbound', workspaceId: wsId, automationId: macro.id }),
    });
    assert.equal(inRes.status, 201);
    const inbound = (await inRes.json()) as { record: { id: string }; plaintextSecret: string };
    assert.ok(inbound.plaintextSecret.startsWith('whsec_'));

    // 2. Reject invalid HMAC signature
    const badHmac = await fetch(`${addr.url}/api/v1/webhooks/${inbound.record.id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-matrix-signature-256': 'sha256=deadbeef' },
      body: JSON.stringify({ ref: 'main' }),
    });
    assert.equal(badHmac.status, 401);

    // 3. Accept valid HMAC signature and trigger automation
    const bodyStr = JSON.stringify({ ref: 'main' });
    const sig = `sha256=${createHmac('sha256', inbound.plaintextSecret).update(bodyStr, 'utf8').digest('hex')}`;
    const goodHmac = await fetch(`${addr.url}/api/v1/webhooks/${inbound.record.id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-matrix-signature-256': sig },
      body: bodyStr,
    });
    assert.equal(goodHmac.status, 200);
    const triggered = (await goodHmac.json()) as { ok: boolean; result: { status: string; reportSummary?: string } };
    assert.equal(triggered.ok, true);
    // Inbound webhooks run unattended (fail-closed): COMPLETED when sandboxed, BLOCKED (FAIL_CLOSED) on degraded hosts.
    if (triggered.result.status === 'BLOCKED') {
      assert.match(String(triggered.result.reportSummary ?? ''), /FAIL_CLOSED/i);
    } else {
      assert.equal(triggered.result.status, 'COMPLETED');
    }

    // 4. Outbound webhook delivery with verifiable HMAC signature
    const deliveries: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    plane.webhookDispatcher.setFetchFn(async (targetUrl, init) => {
      deliveries.push({
        url: targetUrl,
        headers: Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])),
        body: String(init.body ?? ''),
      });
      return new Response('ok', { status: 200 });
    });

    const outRes = await fetch(`${addr.url}/api/v1/webhooks`, {
      method: 'POST',
      headers: { authorization: `Bearer ${sessionTok}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'slack-alerts', direction: 'outbound', targetUrl: 'http://127.0.0.1:9999/hook', topics: ['task.*'], workspaceId: wsId }),
    });
    assert.equal(outRes.status, 201);
    const outbound = (await outRes.json()) as { record: { id: string }; plaintextSecret: string };

    plane.eventBus.publish({ topic: 'task.completed', source: 'test', workspaceId: wsId, payload: { title: 'Done' } });
    await plane.webhookDispatcher.flush();

    assert.equal(deliveries.length, 1);
    const expectedOutSig = `sha256=${createHmac('sha256', outbound.plaintextSecret).update(deliveries[0].body, 'utf8').digest('hex')}`;
    assert.equal(deliveries[0].headers['x-matrix-signature-256'], expectedOutSig);
    assert.equal(deliveries[0].headers['x-matrix-topic'], 'task.completed');

    // 5. Delete webhook
    const delRes = await fetch(`${addr.url}/api/v1/webhooks/${outbound.record.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${sessionTok}` },
    });
    assert.equal(delRes.status, 200);
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
