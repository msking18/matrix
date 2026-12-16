import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { satisfies } from './src/semver.ts';

describe('03-semver-range-matcher hidden', () => {
  it('supports caret (^), tilde (~), inequalities, AND spaces, and OR ||', () => {
    assert.equal(satisfies('1.4.2', '^1.2.3'), true);
    assert.equal(satisfies('2.0.0', '^1.2.3'), false);
    assert.equal(satisfies('0.2.5', '^0.2.3'), true);
    assert.equal(satisfies('0.3.0', '^0.2.3'), false);
    assert.equal(satisfies('0.0.3', '^0.0.3'), true);
    assert.equal(satisfies('0.0.4', '^0.0.3'), false);

    assert.equal(satisfies('1.2.9', '~1.2.3'), true);
    assert.equal(satisfies('1.3.0', '~1.2.3'), false);

    assert.equal(satisfies('1.5.0', '>=1.2.0 <2.0.0'), true);
    assert.equal(satisfies('2.0.0', '>=1.2.0 <2.0.0'), false);
    assert.equal(satisfies('2.1.0', '^1.0.0 || >=2.1.0 <=2.2.0'), true);
    assert.equal(satisfies('2.0.5', '^1.0.0 || >=2.1.0 <=2.2.0'), false);
  });
});
