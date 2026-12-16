import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { extractToc } from './src/toc.ts';

describe('10-markdown-toc-slugger hidden', () => {
  it('skips fenced code blocks, strips inline markdown, and deduplicates slugs', () => {
    const md = [
      '# Intro',
      '```bash',
      '# not a heading',
      '```',
      '## Using `run_shell` & **Bold** [Docs](https://example.com)',
      '~~~python',
      '## also not a heading',
      '~~~',
      '## Intro',
      '### Intro',
    ].join('\n');

    assert.deepEqual(extractToc(md), [
      { level: 1, text: 'Intro', slug: 'intro' },
      { level: 2, text: 'Using run_shell & Bold Docs', slug: 'using-run_shell-bold-docs' },
      { level: 2, text: 'Intro', slug: 'intro-1' },
      { level: 3, text: 'Intro', slug: 'intro-2' },
    ]);
  });
});
