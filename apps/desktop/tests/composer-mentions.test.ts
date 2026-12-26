import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildInlineMentionToken,
  hydrateDraftInlineMentions,
  parseInlineMentions,
} from '../src/ui/components/harness/harness-composer-mentions.js';

describe('Composer @ mentions with spaces and parentheses', () => {
  it('quotes paths with spaces/parentheses on insertion and keeps simple paths unquoted', () => {
    assert.equal(
      buildInlineMentionToken({ kind: 'file', id: 'dataset/YouTube Comments (45K Rows).csv' }),
      '@"dataset/YouTube Comments (45K Rows).csv" ',
    );
    assert.equal(
      buildInlineMentionToken({ kind: 'folder', id: 'my folder/sub' }),
      '@"my folder/sub/" ',
    );
    assert.equal(buildInlineMentionToken({ kind: 'file', id: 'src/app.ts' }), '@src/app.ts ');
  });

  it('parses quoted file/folder mentions without truncating at spaces or parentheses', () => {
    const prompt = 'check @"dataset/YouTube Comments Dataset with Sentiment Toxicity and Spam Labels (45K Rows).csv" and @"my folder/sub/" and @src/app.ts';
    const parsed = parseInlineMentions(prompt);
    assert.deepEqual(parsed.files, [
      'dataset/YouTube Comments Dataset with Sentiment Toxicity and Spam Labels (45K Rows).csv',
      'src/app.ts',
    ]);
    assert.deepEqual(parsed.folders, ['my folder/sub']);
  });

  it('hydrates draft mentions with quotes when needed and avoids duplicates', () => {
    const hydrated = hydrateDraftInlineMentions({
      prompt: 'already has @"dataset/YouTube Comments (45K Rows).csv"',
      files: ['dataset/YouTube Comments (45K Rows).csv', 'other folder/file.txt'],
      folders: ['folder with space'],
    });
    assert.equal(
      hydrated,
      '@"folder with space/" @"other folder/file.txt" already has @"dataset/YouTube Comments (45K Rows).csv"',
    );
  });
});
