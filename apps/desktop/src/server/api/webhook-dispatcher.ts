/**
 * @fileoverview Outbound webhook event dispatcher subscribing to `DaemonEventBus`
 * and delivering HMAC-SHA256 signed JSON payloads to registered outbound URLs.
 */
import type { DaemonEventBus, MatrixEvent } from '../daemon/daemon-event-bus.ts';
import type { WebhooksStore } from '../registry/webhooks-store.ts';
import { matchesEventTopics } from './event-scope-filter.helper.ts';

export type WebhookFetchFn = (url: string, init: RequestInit) => Promise<Response>;

/** Subscribes to `DaemonEventBus` and dispatches matching events to outbound webhooks. */
export class WebhookDispatcher {
  private readonly store: WebhooksStore;
  private fetchFn: WebhookFetchFn;
  private unsub: (() => void) | null = null;
  private readonly pending = new Set<Promise<void>>();

  constructor(eventBus: DaemonEventBus, store: WebhooksStore, fetchFn?: WebhookFetchFn) {
    this.store = store;
    this.fetchFn = fetchFn ?? ((u, init) => fetch(u, init));
    this.unsub = eventBus.subscribe('*', (evt) => {
      if (evt.topic.startsWith('webhook.')) return;
      const task = this.dispatchEvent(evt).finally(() => { this.pending.delete(task); });
      this.pending.add(task);
    });
  }

  /** Overrides the HTTP fetch implementation (used in tests). */
  setFetchFn(fn: WebhookFetchFn): void {
    this.fetchFn = fn;
  }

  /** Waits for all in-flight outbound deliveries to settle. */
  async flush(): Promise<void> {
    await Promise.allSettled([...this.pending]);
  }

  private async dispatchEvent(evt: MatrixEvent): Promise<void> {
    const hooks = this.store.listWebhooks().filter(
      (h) => h.enabled && h.direction === 'outbound' && h.targetUrl && (!h.workspaceId || h.workspaceId === evt.workspaceId),
    );
    if (hooks.length === 0) return;

    const body = JSON.stringify(evt);
    await Promise.allSettled(
      hooks.map(async (hook) => {
        if (!matchesEventTopics(evt.topic, hook.topics.length > 0 ? hook.topics : '*')) return;
        const signature = await this.store.signPayload(hook.id, body);
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 5000);
        timer.unref?.();
        try {
          await this.fetchFn(hook.targetUrl!, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-matrix-event-id': evt.id,
              'x-matrix-topic': evt.topic,
              'x-matrix-signature-256': signature,
            },
            body,
            signal: ac.signal,
          });
        } finally {
          clearTimeout(timer);
        }
      }),
    );
  }

  /** Unsubscribes from `DaemonEventBus`. */
  dispose(): void {
    this.unsub?.();
    this.unsub = null;
  }
}
