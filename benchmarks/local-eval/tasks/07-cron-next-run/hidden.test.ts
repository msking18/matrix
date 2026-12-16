import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { nextRun } from './src/cron.ts';

describe('07-cron-next-run hidden', () => {
  it('computes next UTC run for steps, ranges, lists, and skips non-existent Feb 30', () => {
    assert.equal(
      nextRun('*/15 9-17 * * 1-5', new Date('2026-12-16T09:15:00Z')).toISOString(),
      '2026-12-16T09:30:00.000Z',
    );
    // Friday 2026-12-18T17:50Z -> next weekday 1-5 is Monday 2026-12-21T09:00Z
    assert.equal(
      nextRun('0 9 * * 1-5', new Date('2026-12-18T17:50:00Z')).toISOString(),
      '2026-12-21T09:00:00.000Z',
    );
    // 30th of Feb does not exist -> jumps to March 30
    assert.equal(
      nextRun('5,35 12 30 2,3 *', new Date('2026-02-01T00:00:00Z')).toISOString(),
      '2026-03-30T12:05:00.000Z',
    );
  });
});
