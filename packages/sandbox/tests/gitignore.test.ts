/**
 * @fileoverview Comprehensive unit and integration tests for `@matrix/sandbox`
 * hierarchical `.gitignore` rule compilation and workspace matching.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { compileGitignoreRule, createGitignoreMatcher, matchesGitignoreRule } from '../src/index.ts';

function withTempWorkspace(files: Record<string, string>, fn: (root: string) => void): void {
  const root = mkdtempSync(path.join(os.tmpdir(), 'matrix-gitignore-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(root, ...rel.split('/'));
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, content, 'utf8');
    }
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('compileGitignoreRule', () => {
  it('ignores blank lines and comments while supporting escaped leading # and !', () => {
    assert.equal(compileGitignoreRule(''), null);
    assert.equal(compileGitignoreRule('   \t  '), null);
    assert.equal(compileGitignoreRule('# comment line'), null);
    assert.equal(compileGitignoreRule('!'), null);

    const hashRule = compileGitignoreRule('\\#notes.txt');
    assert.ok(hashRule && !hashRule.negated);
    assert.equal(matchesGitignoreRule(hashRule, '#notes.txt', false), true);
    assert.equal(matchesGitignoreRule(hashRule, 'sub/#notes.txt', false), true);

    const bangRule = compileGitignoreRule('\\!important.txt');
    assert.ok(bangRule && !bangRule.negated);
    assert.equal(matchesGitignoreRule(bangRule, '!important.txt', false), true);
  });

  it('strips unescaped trailing whitespace while preserving escaped trailing space', () => {
    const trimmed = compileGitignoreRule('foo.txt   ');
    assert.ok(trimmed);
    assert.equal(matchesGitignoreRule(trimmed, 'foo.txt', false), true);
    assert.equal(matchesGitignoreRule(trimmed, 'foo.txt ', false), false);

    const escaped = compileGitignoreRule('foo\\   ');
    assert.ok(escaped);
    assert.equal(matchesGitignoreRule(escaped, 'foo ', false), true);
    assert.equal(matchesGitignoreRule(escaped, 'foo', false), false);
  });

  it('handles glob tokens *, ?, **, character classes [abc]/[!0-9], and escaped wildcards', () => {
    const qRule = compileGitignoreRule('file?.ts');
    assert.ok(qRule);
    assert.equal(matchesGitignoreRule(qRule, 'file1.ts', false), true);
    assert.equal(matchesGitignoreRule(qRule, 'file12.ts', false), false);

    const clsRule = compileGitignoreRule('log-[a-c][!0-9].txt');
    assert.ok(clsRule);
    assert.equal(matchesGitignoreRule(clsRule, 'log-ax.txt', false), true);
    assert.equal(matchesGitignoreRule(clsRule, 'log-a5.txt', false), false);
    assert.equal(matchesGitignoreRule(clsRule, 'log-dx.txt', false), false);

    const dblMid = compileGitignoreRule('a/**/b.ts');
    assert.ok(dblMid && dblMid.anchored);
    assert.equal(matchesGitignoreRule(dblMid, 'a/b.ts', false), true);
    assert.equal(matchesGitignoreRule(dblMid, 'a/x/y/b.ts', false), true);
    assert.equal(matchesGitignoreRule(dblMid, 'z/a/b.ts', false), false);

    const dblLead = compileGitignoreRule('**/cache/*.json');
    assert.ok(dblLead);
    assert.equal(matchesGitignoreRule(dblLead, 'cache/a.json', false), true);
    assert.equal(matchesGitignoreRule(dblLead, 'pkg/sub/cache/a.json', false), true);

    const dblTrail = compileGitignoreRule('gen/**');
    assert.ok(dblTrail);
    assert.equal(matchesGitignoreRule(dblTrail, 'gen/a.ts', false), true);
    assert.equal(matchesGitignoreRule(dblTrail, 'gen/sub/b.ts', false), true);
    assert.equal(matchesGitignoreRule(dblTrail, 'gen', true), false);

    const escStar = compileGitignoreRule('literal\\*.txt');
    assert.ok(escStar);
    assert.equal(matchesGitignoreRule(escStar, 'literal*.txt', false), true);
    assert.equal(matchesGitignoreRule(escStar, 'literalX.txt', false), false);
  });
});

describe('createGitignoreMatcher', () => {
  it('always ignores immutable .git, node_modules, and .matrix directories at any depth', () => {
    withTempWorkspace({ '.gitignore': '!node_modules\n!.git\n!.matrix\n' }, (root) => {
      const matcher = createGitignoreMatcher(root);
      assert.equal(matcher.isIgnored('.git', true), true);
      assert.equal(matcher.isIgnored('.git/config', false), true);
      assert.equal(matcher.isIgnored('node_modules', true), true);
      assert.equal(matcher.isIgnored('packages/a/node_modules/pkg/index.js', false), true);
      assert.equal(matcher.isIgnored('.matrix/state.db', false), true);
      assert.equal(matcher.isIgnored('.gitignore', false), false);
    });
  });

  it('handles directory-only rules, anchored vs basename patterns, and negation', () => {
    const rootIgnore = '*.log\n!important.log\nbuild/\n/root-only.txt\na/b.txt\nout/*\n!out/keep.txt\nblocked/\n!blocked/file.txt\n';

    withTempWorkspace({ '.gitignore': rootIgnore }, (root) => {
      const matcher = createGitignoreMatcher(root);
      assert.equal(matcher.isIgnored('app.log', false), true);
      assert.equal(matcher.isIgnored('sub/important.log', false), false);
      assert.equal(matcher.isIgnored('build', true), true);
      assert.equal(matcher.isIgnored('build', false), false);
      assert.equal(matcher.isIgnored('build/bundle.js', false), true);
      assert.equal(matcher.isIgnored('packages/ui/build/app.js', false), true);
      assert.equal(matcher.isIgnored('root-only.txt', false), true);
      assert.equal(matcher.isIgnored('nested/root-only.txt', false), false);
      assert.equal(matcher.isIgnored('a/b.txt', false), true);
      assert.equal(matcher.isIgnored('x/a/b.txt', false), false);
      assert.equal(matcher.isIgnored('out/drop.txt', false), true);
      assert.equal(matcher.isIgnored('out/keep.txt', false), false);
      assert.equal(matcher.isIgnored('blocked/file.txt', false), true);
    });
  });

  it('supports hierarchical nested .gitignore overrides, .git/info/exclude, Windows paths, and caching', () => {
    withTempWorkspace(
      {
        '.git/info/exclude': 'local-secret.env\noverride-me.tmp\n',
        '.gitignore': '*.log\n!override-me.tmp\n',
        'logs/.gitignore': '!debug.log\n/local-only.txt\n',
      },
      (root) => {
        const matcher = createGitignoreMatcher(root);
        assert.equal(matcher.isIgnored('local-secret.env', false), true);
        assert.equal(matcher.isIgnored('override-me.tmp', false), false);
        assert.equal(matcher.isIgnored('logs/error.log', false), true);
        assert.equal(matcher.isIgnored('logs/debug.log', false), false);
        assert.equal(matcher.isIgnored('logs/local-only.txt', false), true);
        assert.equal(matcher.isIgnored('logs/nested/local-only.txt', false), false);
        assert.equal(matcher.isIgnored('local-only.txt', false), false);
        assert.equal(matcher.isIgnored('logs\\error.log', false), true);
        assert.equal(matcher.isIgnored('.\\logs\\debug.log', false), false);
        assert.equal(matcher.isIgnored('packages\\app\\node_modules\\x.js', false), true);

        writeFileSync(path.join(root, 'logs', '.gitignore'), 'debug.log\n', 'utf8');
        assert.equal(matcher.isIgnored('logs/debug.log', false), false);
      },
    );
  });
});
