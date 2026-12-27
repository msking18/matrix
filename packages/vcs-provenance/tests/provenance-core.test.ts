/**
 * @fileoverview Unit tests for Windows-safe path normalization, span reconciler fixes
 * (last-writer-wins, Patience matching, metadata inheritance/propagation), and multi-language AST extraction.
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  createProvenanceSpansFromEdit,
  extractAstSymbols,
  normalizeProvenancePath,
  provenancePathKey,
  reconcileSpansAfterFileEdit,
} from '../src/index.ts';

describe('Windows-safe provenance path normalization', () => {
  it('normalizes slashes, preserves @ext anchors, folds drive-letter case, and canonicalizes disk casing', async () => {
    assert.equal(normalizeProvenancePath(undefined, '  .\\src\\Core\\App.ts  '), 'src/Core/App.ts');
    assert.equal(normalizeProvenancePath('D:\\Workspace', '@ext/shared\\utils\\math.ts'), '@ext/shared/utils/math.ts');
    if (process.platform === 'win32') {
      assert.equal(normalizeProvenancePath('D:\\Workspace\\Repo', 'd:/Workspace/Repo/src/a.ts'), 'src/a.ts');
    } else {
      assert.equal(normalizeProvenancePath('/workspace/repo', '/workspace/repo/src/a.ts'), 'src/a.ts');
    }
    assert.equal(provenancePathKey('src/App.ts', true), 'src/app.ts');
    assert.equal(provenancePathKey('src/App.ts', false), 'src/App.ts');

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'matrix-path-norm-'));
    try {
      await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
      await fs.writeFile(path.join(tmpDir, 'src', 'MyWidget.ts'), 'export const x = 1;\n', 'utf8');
      const normalized = normalizeProvenancePath(tmpDir, path.join(tmpDir, 'src', 'mywidget.ts'));
      if (process.platform === 'win32') {
        assert.equal(normalized, 'src/MyWidget.ts');
      } else {
        assert.equal(normalized, 'src/mywidget.ts');
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Span reconciler last-writer-wins, Patience matching & metadata propagation', () => {
  it('prefers newer spans on overlaps, ignores inactive refs, and propagates upstreamProvider/apiKeyId/memoryNodeIds', () => {
    const content = 'const a = 1;\nconst b = 2;\nconst c = 3;';
    const older = createProvenanceSpansFromEdit({
      idPrefix: 'old', projectId: 'p1', conversationNodeId: 'n1', turnId: 't1',
      filePath: 'src/x.ts', startLine: 1, endLine: 3, fileContent: content,
      authorType: 'LLM', modelId: 'gemini-2.5-pro', createdAt: '2026-11-28T10:00:00Z',
    });
    const newer = createProvenanceSpansFromEdit({
      idPrefix: 'new', projectId: 'p1', conversationNodeId: 'n2', turnId: 't2',
      filePath: 'src/x.ts', startLine: 1, endLine: 3, fileContent: content,
      authorType: 'LLM', modelId: 'claude-sonnet-4', createdAt: '2026-11-28T11:00:00Z',
    });

    const out = reconcileSpansAfterFileEdit([older, newer], content);
    const active = out.filter((s) => s.status === 'DIRTY');
    assert.equal(active.length, 1);
    assert.equal(active[0]?.modelId, 'claude-sonnet-4');
    assert.ok(out.some((s) => s.id === older.id && s.status === 'OVERWRITTEN'));

    const historicalOnly = [{ ...older, status: 'OVERWRITTEN' as const, projectId: 'stale-proj', filePath: 'stale.ts' }];
    const fresh = reconcileSpansAfterFileEdit(historicalOnly, 'const z = 9;\n', {
      projectId: 'real-proj',
      filePath: 'src/real.ts',
      authorType: 'LLM',
      provider: 'openrouter',
      modelId: 'claude-sonnet-4',
      upstreamProvider: 'AWS Bedrock',
      apiKeyId: 'key-42',
      memoryNodeIds: ['mem-1', 'mem-2'],
    });
    const created = fresh.find((s) => s.status === 'DIRTY');
    assert.equal(created?.projectId, 'real-proj');
    assert.equal(created?.filePath, 'src/real.ts');
    assert.equal(created?.upstreamProvider, 'AWS Bedrock');
    assert.equal(created?.apiKeyId, 'key-42');
    assert.deepEqual(created?.memoryNodeIds, ['mem-1', 'mem-2']);

    const noAuthor = reconcileSpansAfterFileEdit(historicalOnly, 'const q = 1;\n');
    const fallbackSpan = noAuthor.find((s) => s.status === 'DIRTY');
    assert.equal(fallbackSpan?.projectId, 'unknown-project');
    assert.equal(fallbackSpan?.filePath, '');
  });

  it('uses Patience unique-line anchors on >550-line files with blank lines without collapsing', () => {
    const oldLines: string[] = [];
    for (let i = 0; i < 600; i++) {
      oldLines.push(i % 4 === 0 ? '' : `export const lineValue_${i} = ${i};`);
    }
    const oldSrc = oldLines.join('\n');
    const bigSpan = createProvenanceSpansFromEdit({
      projectId: 'p1', conversationNodeId: 'n1', turnId: 't1',
      filePath: 'src/big.ts', startLine: 1, endLine: 600, fileContent: oldSrc,
      authorType: 'LLM', modelId: 'gemini-2.5-pro', costUsd: 1.0,
    });

    const newLines = [...oldLines];
    newLines[2] = 'export const editedTop = true;';
    newLines[301] = 'export const editedMid = true;';
    newLines[598] = 'export const editedBot = true;';
    const reconciled = reconcileSpansAfterFileEdit([bigSpan], newLines.join('\n'), { authorType: 'HUMAN' });

    const llmLines = reconciled
      .filter((s) => s.status === 'DIRTY' && s.authorType === 'LLM')
      .reduce((acc, s) => acc + (s.endLine - s.startLine + 1), 0);
    const humanLines = reconciled
      .filter((s) => s.status === 'DIRTY' && s.authorType === 'HUMAN')
      .reduce((acc, s) => acc + (s.endLine - s.startLine + 1), 0);
    assert.equal(llmLines, 597);
    assert.equal(humanLines, 3);
  });
});

describe('Multi-language AST symbol extraction & TS lexer edge cases', () => {
  it('handles TS regex literals with quotes and nested template literal ${...} braces', () => {
    const tsSrc = [
      'export function sanitize(input: string): string {',
      '  const cleaned = input.replace(/["\']/g, "");',
      '  const wrapped = `pre ${format({ a: "}" })} ${`inner ${cleaned}`} post`;',
      '  return wrapped;',
      '}',
      'export function afterSanitize() {',
      '  return 42;',
      '}',
    ].join('\n');
    const syms = extractAstSymbols(tsSrc, 'src/util.ts');
    assert.deepEqual(syms, [
      { symbolPath: 'sanitize', startLine: 1, endLine: 5 },
      { symbolPath: 'afterSanitize', startLine: 6, endLine: 8 },
    ]);
  });

  it('extracts Python, Go, and Rust symbols by extension and auto-detection', () => {
    const pySrc = [
      'class AuthService:',
      '    def __init__(self, secret: str):',
      '        self.secret = secret',
      '',
      '    async def verify(self, token: str) -> bool:',
      '        """Verify token."""',
      '        return token.startswith(self.secret)',
      '',
      'def helper():',
      '    return True',
    ].join('\n');
    assert.deepEqual(extractAstSymbols(pySrc, 'auth.py'), [
      { symbolPath: 'AuthService', startLine: 1, endLine: 7 },
      { symbolPath: 'AuthService.__init__', startLine: 2, endLine: 3 },
      { symbolPath: 'AuthService.verify', startLine: 5, endLine: 7 },
      { symbolPath: 'helper', startLine: 9, endLine: 10 },
    ]);
    assert.equal(extractAstSymbols(pySrc).length, 4);

    const goSrc = [
      'package store',
      'type Repo struct {',
      '  name string',
      '}',
      'func (r *Repo) Get(id string) string {',
      '  return id',
      '}',
      'func NewRepo() *Repo {',
      '  return &Repo{}',
      '}',
    ].join('\n');
    assert.deepEqual(extractAstSymbols(goSrc, 'repo.go'), [
      { symbolPath: 'Repo', startLine: 2, endLine: 4 },
      { symbolPath: 'Repo.Get', startLine: 5, endLine: 7 },
      { symbolPath: 'NewRepo', startLine: 8, endLine: 10 },
    ]);

    const rsSrc = [
      'pub struct Cache {',
      '    size: usize,',
      '}',
      'impl Cache {',
      '    pub fn get<\'a>(&\'a self, key: &\'a str) -> Option<&\'a str> {',
      '        None',
      '    }',
      '}',
      'pub enum Mode {',
      '    Fast,',
      '}',
    ].join('\n');
    assert.deepEqual(extractAstSymbols(rsSrc, 'cache.rs'), [
      { symbolPath: 'Cache', startLine: 1, endLine: 3 },
      { symbolPath: 'Cache', startLine: 4, endLine: 8 },
      { symbolPath: 'Cache.get', startLine: 5, endLine: 7 },
      { symbolPath: 'Mode', startLine: 9, endLine: 11 },
    ]);
  });
});
