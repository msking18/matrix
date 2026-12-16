import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseCsv } from './src/csv.ts';

describe('02-csv-rfc4180-parser hidden', () => {
  it('parses quoted commas, escaped quotes, embedded newlines, CRLF, and trailing empty fields', () => {
    const csv = 'name,note,tags\r\n"Alice, B.","Says ""hi""","one\ntwo"\r\nBob,,\r\n';
    assert.deepEqual(parseCsv(csv), [
      ['name', 'note', 'tags'],
      ['Alice, B.', 'Says "hi"', 'one\ntwo'],
      ['Bob', '', ''],
    ]);
  });

  it('handles empty input and single trailing empty cell without trailing newline', () => {
    assert.deepEqual(parseCsv(''), []);
    assert.deepEqual(parseCsv('a,b,'), [['a', 'b', '']]);
    assert.deepEqual(parseCsv('"only"'), [['only']]);
  });
});
