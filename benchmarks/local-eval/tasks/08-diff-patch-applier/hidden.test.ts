import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applyUnifiedPatch } from './src/patch.ts';

describe('08-diff-patch-applier hidden', () => {
  it('applies multiple hunks with cumulative line offset and rejects mismatched context', () => {
    const src = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].join('\n');
    const patch = [
      '--- a/file.txt',
      '+++ b/file.txt',
      '@@ -1,3 +1,4 @@',
      ' a',
      '+a2',
      ' b',
      ' c',
      '@@ -5,3 +6,2 @@',
      ' e',
      '-f',
      ' g',
    ].join('\n');
    assert.equal(applyUnifiedPatch(src, patch), ['a', 'a2', 'b', 'c', 'd', 'e', 'g'].join('\n'));

    const badPatch = ['@@ -1,2 +1,2 @@', ' a', '-WRONG', '+x'].join('\n');
    assert.throws(() => applyUnifiedPatch(src, badPatch), /mismatch|not match|context/i);
  });
});
