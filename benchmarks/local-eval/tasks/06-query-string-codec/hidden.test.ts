import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseQuery, stringifyQuery } from './src/qs.ts';

describe('06-query-string-codec hidden', () => {
  it('parses leading ?, + spaces, repeated keys, and single-level bracket objects', () => {
    const parsed = parseQuery('?q=hello+world&tag=a&tag=b&filter[status]=open&filter[env]=prod&empty=');
    assert.deepEqual(parsed, {
      q: 'hello world',
      tag: ['a', 'b'],
      filter: { status: 'open', env: 'prod' },
      empty: '',
    });
  });

  it('stringifies primitives, arrays, nested objects, and skips null/undefined', () => {
    const qs = stringifyQuery({
      q: 'a b',
      skip: undefined,
      nil: null,
      tag: ['x', 'y'],
      filter: { status: 'open' },
    });
    assert.deepEqual(parseQuery(qs), {
      q: 'a b',
      tag: ['x', 'y'],
      filter: { status: 'open' },
    });
  });
});
