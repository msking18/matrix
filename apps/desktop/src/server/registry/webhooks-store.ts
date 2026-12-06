/**
 * @fileoverview Vault-encrypted webhooks store (`webhooks` in `~/.matrix/global.db`)
 * with HMAC-SHA256 signing and constant-time signature verification.
 */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { VaultEnclave } from '../../../../../packages/security-vault/src/index.ts';

export type WebhookDirection = 'inbound' | 'outbound';

export interface WebhookRecord {
  id: string;
  name: string;
  direction: WebhookDirection;
  workspaceId: string | null;
  automationId: string | null;
  targetUrl: string | null;
  topics: string[];
  enabled: boolean;
  createdAt: string;
}

export interface CreateWebhookInput {
  name: string;
  direction: WebhookDirection;
  workspaceId?: string | null;
  automationId?: string | null;
  targetUrl?: string | null;
  topics?: string[];
  enabled?: boolean;
}

export interface CreateWebhookResult {
  record: WebhookRecord;
  plaintextSecret: string;
}

const WEBHOOKS_DDL = `
CREATE TABLE IF NOT EXISTS webhooks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  direction TEXT NOT NULL,
  workspace_id TEXT,
  automation_id TEXT,
  target_url TEXT,
  topics_json TEXT NOT NULL,
  encrypted_secret TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);`;

function mapRow(row: Record<string, unknown>): WebhookRecord {
  let topics: string[] = [];
  try {
    const parsed = JSON.parse(String(row.topics_json ?? '[]')) as unknown;
    if (Array.isArray(parsed)) topics = parsed.filter((v): v is string => typeof v === 'string');
  } catch { /* ignore */ }
  return {
    id: String(row.id),
    name: String(row.name),
    direction: row.direction === 'inbound' ? 'inbound' : 'outbound',
    workspaceId: row.workspace_id ? String(row.workspace_id) : null,
    automationId: row.automation_id ? String(row.automation_id) : null,
    targetUrl: row.target_url ? String(row.target_url) : null,
    topics,
    enabled: Number(row.enabled ?? 1) !== 0,
    createdAt: String(row.created_at),
  };
}

/** Manages inbound/outbound webhooks with VaultEnclave-sealed HMAC secrets. */
export class WebhooksStore {
  readonly #db: DatabaseSync;
  readonly #enclave: VaultEnclave;

  constructor(db: DatabaseSync, enclave: VaultEnclave) {
    this.#db = db;
    this.#enclave = enclave;
    this.#db.exec(WEBHOOKS_DDL);
  }

  /** Creates a webhook, sealing its HMAC secret in `VaultEnclave` and returning it once. */
  createWebhook(input: CreateWebhookInput): CreateWebhookResult {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name) throw new Error('Webhook name must be non-empty');
    if (input.direction !== 'inbound' && input.direction !== 'outbound') {
      throw new Error('Webhook direction must be "inbound" or "outbound"');
    }
    if (input.direction === 'outbound' && !input.targetUrl?.trim()) {
      throw new Error('Outbound webhook requires targetUrl');
    }
    if (input.direction === 'inbound' && (!input.workspaceId?.trim() || !input.automationId?.trim())) {
      throw new Error('Inbound webhook requires workspaceId and automationId');
    }

    const id = `wh-${randomUUID().slice(0, 12)}`;
    const plaintextSecret = `whsec_${randomBytes(24).toString('hex')}`;
    const encryptedSecret = Buffer.from(this.#enclave.encryptSecret(plaintextSecret)).toString('base64');
    const topics = Array.isArray(input.topics) ? input.topics.map((t) => String(t).trim()).filter(Boolean) : ['*'];
    const createdAt = new Date().toISOString();
    const enabled = input.enabled !== false;

    this.#db.prepare(
      `INSERT INTO webhooks (id, name, direction, workspace_id, automation_id, target_url, topics_json, encrypted_secret, enabled, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      name,
      input.direction,
      input.workspaceId?.trim() || null,
      input.automationId?.trim() || null,
      input.targetUrl?.trim() || null,
      JSON.stringify(topics),
      encryptedSecret,
      enabled ? 1 : 0,
      createdAt,
    );

    return {
      plaintextSecret,
      record: {
        id,
        name,
        direction: input.direction,
        workspaceId: input.workspaceId?.trim() || null,
        automationId: input.automationId?.trim() || null,
        targetUrl: input.targetUrl?.trim() || null,
        topics,
        enabled,
        createdAt,
      },
    };
  }

  listWebhooks(): WebhookRecord[] {
    const rows = this.#db.prepare('SELECT * FROM webhooks ORDER BY created_at DESC, id ASC').all() as Array<Record<string, unknown>>;
    return rows.map(mapRow);
  }

  getWebhook(hookId: string): WebhookRecord | null {
    const row = this.#db.prepare('SELECT * FROM webhooks WHERE id = ?').get(hookId.trim()) as Record<string, unknown> | undefined;
    return row ? mapRow(row) : null;
  }

  deleteWebhook(hookId: string): boolean {
    const res = this.#db.prepare('DELETE FROM webhooks WHERE id = ?').run(hookId.trim());
    return Number(res.changes ?? 0) > 0;
  }

  /** Computes `sha256=<hex>` HMAC signature for `rawBody` using the hook's sealed secret. */
  async signPayload(hookId: string, rawBody: string): Promise<string> {
    const row = this.#db.prepare('SELECT encrypted_secret FROM webhooks WHERE id = ?').get(hookId.trim()) as { encrypted_secret?: string } | undefined;
    if (!row?.encrypted_secret) throw new Error(`Unknown webhook "${hookId}"`);
    return this.#enclave.withEphemeralSecret(Buffer.from(row.encrypted_secret, 'base64'), async (buf) => {
      const hex = createHmac('sha256', buf).update(rawBody, 'utf8').digest('hex');
      return `sha256=${hex}`;
    });
  }

  /** Constant-time verification of `X-Matrix-Signature-256` against `rawBody`. */
  async verifySignature(hookId: string, rawBody: string, signatureHeader: string | undefined): Promise<boolean> {
    if (!signatureHeader || !signatureHeader.startsWith('sha256=')) return false;
    try {
      const expected = await this.signPayload(hookId, rawBody);
      const a = Buffer.from(signatureHeader.trim(), 'utf8');
      const b = Buffer.from(expected, 'utf8');
      return a.byteLength === b.byteLength && timingSafeEqual(a, b);
    } catch {
      return false;
    }
  }
}
