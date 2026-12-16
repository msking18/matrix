import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AsyncQueue } from './src/queue.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('05-async-task-queue hidden', () => {
  it('enforces maxConcurrency, FIFO order, retries, and AbortSignal', async () => {
    const q = new AsyncQueue({ maxConcurrency: 2 });
    let active = 0, maxActive = 0;
    const order: number[] = [];

    const tasks = [1, 2, 3, 4].map((n) =>
      q.add(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        order.push(n);
        await sleep(25);
        active -= 1;
        return n * 10;
      }),
    );

    const ac = new AbortController();
    const abortedPromise = q.add(async () => 999, { signal: ac.signal });
    ac.abort(new Error('cancelled'));
    await assert.rejects(() => abortedPromise, /cancelled|AbortError/);

    const results = await Promise.all(tasks);
    assert.deepEqual(results, [10, 20, 30, 40]);
    assert.equal(maxActive, 2);
    assert.deepEqual(order, [1, 2, 3, 4]);

    let attempts = 0;
    const retried = await q.add(
      async () => {
        attempts += 1;
        if (attempts < 3) throw new Error('transient');
        return 'ok';
      },
      { retries: 2 },
    );
    assert.equal(retried, 'ok');
    assert.equal(attempts, 3);
  });
});
