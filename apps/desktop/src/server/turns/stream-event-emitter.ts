/**
 * @fileoverview Coalesces high-frequency `thought_delta` / `assistant_delta` SQLite writes
 * while streaming live SSE events immediately to subscribers.
 */
import { randomUUID } from 'node:crypto';
import type { TurnStreamEvent, TurnStreamEventType } from '../../ipc/harness-contracts.ts';
import type { TurnStore } from './turn-store.ts';

const DELTA_FLUSH_CHARS = 512;
const DELTA_FLUSH_MS = 250;

/** Options for {@link createTurnStreamEmitter}. */
export interface TurnStreamEmitterOptions {
  runId: string;
  turnId: string;
  turnStore: Pick<TurnStore, 'appendEvent'>;
  replay: TurnStreamEvent[];
  subscribers: Iterable<(event: TurnStreamEvent) => void>;
}

/**
 * Creates a turn stream emitter that broadcasts token deltas immediately over SSE
 * while batching contiguous `thought_delta` / `assistant_delta` SQLite inserts.
 */
export function createTurnStreamEmitter(opts: TurnStreamEmitterOptions): {
  emit: (eventType: TurnStreamEventType, payload: Record<string, unknown>, toolName?: string) => void;
  flush: () => void;
} {
  let liveSeq = 0;
  let dbSeq = 0;
  let pendingType: 'thought_delta' | 'assistant_delta' | null = null;
  let pendingText = '';
  let pendingStartedAt = 0;

  const flush = (): void => {
    if (!pendingType || !pendingText) {
      pendingType = null;
      pendingText = '';
      pendingStartedAt = 0;
      return;
    }
    const eventType = pendingType;
    const text = pendingText;
    pendingType = null;
    pendingText = '';
    pendingStartedAt = 0;
    opts.turnStore.appendEvent({ turnId: opts.turnId, seq: ++dbSeq, eventType, payload: { text } });
  };

  const emit = (eventType: TurnStreamEventType, payload: Record<string, unknown>, toolName?: string): void => {
    if ((eventType === 'thought_delta' || eventType === 'assistant_delta') && typeof payload.text === 'string') {
      const evt: TurnStreamEvent = {
        id: `live-${randomUUID().slice(0, 8)}`,
        turnId: opts.turnId,
        runId: opts.runId,
        seq: ++liveSeq,
        eventType,
        payload,
        createdAt: new Date().toISOString(),
      };
      const last = opts.replay[opts.replay.length - 1];
      if (last && last.eventType === eventType && typeof last.payload.text === 'string') {
        last.payload = { ...last.payload, text: `${last.payload.text}${payload.text}` };
        last.seq = evt.seq;
      } else {
        opts.replay.push({ ...evt, payload: { ...payload } });
      }
      for (const sub of opts.subscribers) sub(evt);

      if (pendingType && pendingType !== eventType) flush();
      if (!pendingType) {
        pendingType = eventType;
        pendingStartedAt = Date.now();
      }
      pendingText += payload.text;
      if (pendingText.length >= DELTA_FLUSH_CHARS || Date.now() - pendingStartedAt >= DELTA_FLUSH_MS) {
        flush();
      }
      return;
    }

    flush();
    const persisted = opts.turnStore.appendEvent({
      turnId: opts.turnId,
      seq: ++dbSeq,
      eventType,
      ...(toolName ? { toolName } : {}),
      payload,
    });
    const evt: TurnStreamEvent = { ...persisted, seq: ++liveSeq, runId: opts.runId };
    opts.replay.push(evt);
    for (const sub of opts.subscribers) sub(evt);
  };

  return { emit, flush };
}
