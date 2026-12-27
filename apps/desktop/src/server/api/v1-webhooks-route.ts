/**
 * @fileoverview HTTP route handlers for session-only webhook CRUD (`/api/v1/webhooks`)
 * and HMAC-SHA256 authenticated inbound webhook triggers (`POST /api/v1/webhooks/:hookId`).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthPrincipal } from '../../../../../packages/shared-types/src/index.ts';
import { readJsonBody, sendJson } from '../http/http-utils.helper.ts';
import type { CreateWebhookInput } from '../registry/webhooks-store.ts';
import type { BootstrappedControlPlane } from '../workspace/workspace-bootstrap.ts';
import { requireSessionPrincipal } from './api-auth.helper.ts';

const MAX_WEBHOOK_BODY = 8 * 1024 * 1024;

async function readRawBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if ((total += buf.byteLength) > MAX_WEBHOOK_BODY) throw new Error('Webhook body exceeds 8 MiB limit');
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Handles inbound `POST /api/v1/webhooks/:hookId` via HMAC-SHA256 verification. */
export async function handleInboundWebhookTrigger(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  plane: BootstrappedControlPlane,
): Promise<boolean> {
  const match = url.pathname.match(/^\/api\/v1\/webhooks\/([^/]+)$/);
  if (!match || (req.method ?? 'GET').toUpperCase() !== 'POST') return false;

  const hookId = decodeURIComponent(match[1]);
  const hook = plane.globalRegistry.webhooks.getWebhook(hookId);
  if (!hook || !hook.enabled || hook.direction !== 'inbound') {
    sendJson(res, 404, { ok: false, error: `Unknown or disabled inbound webhook "${hookId}"` });
    return true;
  }

  const rawBody = await readRawBody(req);
  const sig = typeof req.headers['x-matrix-signature-256'] === 'string' ? req.headers['x-matrix-signature-256'] : undefined;
  const valid = await plane.globalRegistry.webhooks.verifySignature(hookId, rawBody, sig);
  if (!valid) {
    sendJson(res, 401, { ok: false, error: 'Unauthorized: invalid or missing X-Matrix-Signature-256' });
    return true;
  }

  let parsedPayload: unknown = rawBody;
  try { parsedPayload = rawBody.trim() ? JSON.parse(rawBody) : {}; } catch { /* keep raw text */ }

  plane.eventBus.publish({
    topic: 'webhook.inbound.received',
    source: 'webhooks',
    ...(hook.workspaceId ? { workspaceId: hook.workspaceId } : {}),
    payload: { hookId: hook.id, automationId: hook.automationId, payload: parsedPayload },
  });

  if (!hook.workspaceId || !hook.automationId) {
    sendJson(res, 400, { ok: false, error: 'Inbound webhook missing workspaceId or automationId' });
    return true;
  }
  const rt = plane.resolveRuntime(hook.workspaceId);
  const inputStr = typeof parsedPayload === 'string' ? parsedPayload : JSON.stringify(parsedPayload);
  const startedAt = new Date().toISOString();
  const result = await rt.automations.invokeAutomation({
    automationId: hook.automationId,
    parentNodeId: `webhook:${hook.id}`,
    input: inputStr,
    isUnattended: true,
  });
  try {
    plane.globalRegistry.automationInbox.recordRun({
      scheduleId: null,
      workspaceId: hook.workspaceId,
      workflowId: result.automation.id,
      workflowName: result.automation.title,
      status: result.status,
      summary: result.reportSummary,
      generatedTaskIds: result.generatedTaskIds,
      costUsd: result.costUsd,
      totalTokens: result.totalTokens,
      durationMs: result.durationMs,
      startedAt,
      completedAt: new Date().toISOString(),
    });
  } catch { /* non-fatal inbox log */ }
  sendJson(res, 200, { ok: true, hookId: hook.id, result });
  return true;
}

/** Handles session-only webhook management (`/api/v1/webhooks` CRUD). */
export async function handleWebhookManagementRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  plane: BootstrappedControlPlane,
  principal: AuthPrincipal,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  if (url.pathname === '/api/v1/webhooks' && method === 'GET') {
    if (!requireSessionPrincipal(res, principal)) return true;
    sendJson(res, 200, { ok: true, webhooks: plane.globalRegistry.webhooks.listWebhooks() });
    return true;
  }
  if (url.pathname === '/api/v1/webhooks' && method === 'POST') {
    if (!requireSessionPrincipal(res, principal)) return true;
    const body = (await readJsonBody(req)) as CreateWebhookInput;
    const created = plane.globalRegistry.webhooks.createWebhook(body);
    sendJson(res, 201, { ok: true, ...created });
    return true;
  }
  const delMatch = url.pathname.match(/^\/api\/v1\/webhooks\/([^/]+)$/);
  if (delMatch && method === 'DELETE') {
    if (!requireSessionPrincipal(res, principal)) return true;
    const hookId = decodeURIComponent(delMatch[1]);
    const deleted = plane.globalRegistry.webhooks.deleteWebhook(hookId);
    sendJson(res, deleted ? 200 : 404, { ok: deleted, hookId });
    return true;
  }
  return false;
}
