/**
 * @fileoverview Typed internal pub/sub event bus with bounded replay buffer
 * for Matrix daemon subsystems, workspaces, and approval flows.
 */
import { randomUUID } from 'node:crypto';

/** Canonical Matrix daemon event envelope. */
export interface MatrixEvent<T = Record<string, unknown>> {
  id: string;
  timestamp: string;
  workspaceId?: string;
  topic: string;
  source: string;
  payload: T;
}

interface Subscription {
  topics: string[] | '*';
  listener: (evt: MatrixEvent) => void;
}

function matchesTopic(topic: string, patterns: string[] | '*'): boolean {
  if (patterns === '*') return true;
  for (const pattern of patterns) {
    if (pattern === '*' || pattern === topic) return true;
    if (pattern.endsWith('.*') && topic.startsWith(pattern.slice(0, -1))) return true;
  }
  return false;
}

/** Internal typed event bus supporting exact/wildcard topic routing and bounded replay. */
export class DaemonEventBus {
  private readonly maxReplay: number;
  private readonly buffer: MatrixEvent[] = [];
  private readonly subscriptions = new Set<Subscription>();

  constructor(maxReplay = 200) {
    this.maxReplay = Number.isFinite(maxReplay) && maxReplay >= 0 ? Math.floor(maxReplay) : 200;
  }

  /** Publishes an event, retains it in the replay ring buffer, and notifies subscribers. */
  publish<T extends Record<string, unknown>>(input: Omit<MatrixEvent<T>, 'id' | 'timestamp'>): MatrixEvent<T> {
    const event: MatrixEvent<T> = {
      id: `evt-${randomUUID().slice(0, 12)}`,
      timestamp: new Date().toISOString(),
      ...input,
    };
    if (this.maxReplay > 0) {
      this.buffer.push(event);
      if (this.buffer.length > this.maxReplay) {
        this.buffer.splice(0, this.buffer.length - this.maxReplay);
      }
    }
    for (const sub of [...this.subscriptions]) {
      if (!matchesTopic(event.topic, sub.topics)) continue;
      try {
        sub.listener(event);
      } catch {
        // Isolate subscriber errors so one faulty listener never drops peer deliveries.
      }
    }
    return event;
  }

  /** Subscribes to exact topics, trailing `.*` prefix wildcards, or `*` for all events. */
  subscribe(topics: string[] | '*', listener: (evt: MatrixEvent) => void): () => void {
    const sub: Subscription = { topics, listener };
    this.subscriptions.add(sub);
    return () => {
      this.subscriptions.delete(sub);
    };
  }

  /** Returns recent buffered events, optionally filtered by topic patterns and capped to `limit`. */
  recent(limit?: number, topics?: string[]): MatrixEvent[] {
    const filtered = topics && topics.length > 0
      ? this.buffer.filter((evt) => matchesTopic(evt.topic, topics))
      : [...this.buffer];
    if (limit === undefined) return filtered;
    const count = Math.max(0, Math.floor(limit));
    return count === 0 ? [] : filtered.slice(-count);
  }
}
