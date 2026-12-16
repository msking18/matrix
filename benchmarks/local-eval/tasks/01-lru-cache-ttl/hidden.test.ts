import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LruCache } from './src/lru.ts';

describe('01-lru-cache-ttl hidden', () => {
  it('refreshes recency on get() and set() of existing key', () => {
    const c = new LruCache<string, number>({ capacity: 2 });
    c.set('a', 1);
    c.set('b', 2);
    assert.equal(c.get('a'), 1); // 'a' is now MRU, 'b' is LRU
    c.set('c', 3); // should evict 'b', not 'a'
    assert.equal(c.get('b'), undefined);
    assert.equal(c.get('a'), 1);

    c.set('a', 10); // 'a' refreshed to MRU, 'c' is LRU
    c.set('d', 4); // should evict 'c'
    assert.equal(c.get('c'), undefined);
    assert.equal(c.get('a'), 10);
    assert.equal(c.get('d'), 4);
  });

  it('evicts expired TTL entries lazily and does not count them toward capacity', () => {
    let t = 1000;
    const c = new LruCache<string, string>({ capacity: 2, defaultTtlMs: 100, now: () => t });
    c.set('a', 'A');
    c.set('b', 'B', 300);
    t = 1150; // 'a' expired, 'b' still valid
    assert.equal(c.get('a'), undefined);
    assert.equal(c.has('a'), false);
    assert.equal(c.size, 1);

    c.set('c', 'C'); // should not evict 'b' because 'a' was expired
    assert.equal(c.get('b'), 'B');
    assert.equal(c.get('c'), 'C');

    t = 1260; // 'c' expired (1150+100=1250), 'b' still valid (1000+300=1300)
    c.set('d', 'D'); // should prune expired 'c' rather than evicting valid 'b'
    assert.equal(c.get('b'), 'B');
    assert.equal(c.get('d'), 'D');
    assert.equal(c.size, 2);
  });
});
