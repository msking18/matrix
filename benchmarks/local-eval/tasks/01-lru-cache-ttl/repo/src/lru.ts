/**
 * LRU Cache with optional per-entry TTL (ms) and injectable clock.
 */
export class LruCache<K, V> {
  private readonly capacity: number;
  private readonly defaultTtlMs?: number;
  private readonly now: () => number;
  private readonly map = new Map<K, { value: V; expiresAt?: number }>();

  constructor(opts: { capacity: number; defaultTtlMs?: number; now?: () => number }) {
    if (!Number.isInteger(opts.capacity) || opts.capacity < 1) {
      throw new Error('capacity must be >= 1');
    }
    this.capacity = opts.capacity;
    this.defaultTtlMs = opts.defaultTtlMs;
    this.now = opts.now ?? (() => Date.now());
  }

  get(key: K): V | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    // BUG: ignores TTL expiration and does not refresh LRU recency
    return entry.value;
  }

  set(key: K, value: V, ttlMs = this.defaultTtlMs): void {
    const expiresAt = ttlMs !== undefined ? this.now() + ttlMs : undefined;
    if (this.map.has(key)) {
      // BUG: overwrites in-place without moving to MRU
      this.map.set(key, { value, expiresAt });
      return;
    }
    if (this.map.size >= this.capacity) {
      const oldestKey = this.map.keys().next().value as K;
      this.map.delete(oldestKey);
    }
    this.map.set(key, { value, expiresAt });
  }

  has(key: K): boolean {
    return this.get(key) !== undefined;
  }

  get size(): number {
    return this.map.size;
  }
}
