/**
 * @fileoverview Unit tests for transactional `ProvenanceRepository` methods,
 * proportional turn metadata backfill, case-insensitive path matching, and deduped attribution.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProvenanceSpanRecord } from '../../shared-types/src/index.ts';
import { applyMigrations, MatrixDatabase, ProvenanceRepository } from '../src/index.ts';

function makeSpan(overrides: Partial<ProvenanceSpanRecord> = {}): ProvenanceSpanRecord {
  return {
    id: 'span-1',
    projectId: 'p1',
    conversationNodeId: 'n1',
    turnId: 'turn-1',
    filePath: 'src/App.ts',
    startLine: 1,
    endLine: 10,
    astSymbolPath: 'App.render',
    lineContentHashes: ['h1'],
    authorType: 'LLM',
    provider: 'gemini',
    requestedModelId: 'gemini-2.5-pro',
    modelId: 'gemini-2.5-pro',
    upstreamProvider: null,
    apiKeyId: 'k1',
    memoryNodeIds: [],
    costUsd: 0.1,
    status: 'DIRTY',
    vcsRevisionId: null,
    createdAt: '2026-11-28T10:00:00.000Z',
    ...overrides,
  };
}

test('ProvenanceRepository.replaceFileSpans atomically replaces spans and supports win32 casing', () => {
  const db = new MatrixDatabase(':memory:');
  try {
    applyMigrations(db);
    const prov = new ProvenanceRepository(db);
    prov.insertSpan(makeSpan({ id: 's-old-1', filePath: 'src/App.ts', startLine: 1, endLine: 5 }));
    prov.insertSpan(makeSpan({ id: 's-other', filePath: 'src/Other.ts', startLine: 1, endLine: 5 }));

    const queryPath = process.platform === 'win32' ? 'src/app.ts' : 'src/App.ts';
    assert.equal(prov.getFileSpans('p1', queryPath).length, 1);

    prov.replaceFileSpans('p1', queryPath, [
      makeSpan({ id: 's-new-1', filePath: 'src/App.ts', startLine: 1, endLine: 8 }),
      makeSpan({ id: 's-new-2', filePath: 'src/App.ts', startLine: 9, endLine: 12, status: 'OVERWRITTEN' }),
    ]);

    assert.equal(prov.getFileSpans('p1', queryPath).length, 1);
    assert.equal(prov.getFileSpans('p1', queryPath, true).length, 2);
    assert.equal(prov.getFileSpans('p1', 'src/Other.ts').length, 1);

    // Duplicate ID inside nextSpans triggers rollback, preserving prior spans intact.
    assert.throws(() => {
      prov.replaceFileSpans('p1', queryPath, [
        makeSpan({ id: 'dup-id', filePath: 'src/App.ts' }),
        makeSpan({ id: 'dup-id', filePath: 'src/App.ts' }),
      ]);
    });
    assert.deepEqual(
      prov.getFileSpans('p1', queryPath, true).map((s) => s.id),
      ['s-new-1', 's-new-2'],
    );
  } finally {
    db.close();
  }
});

test('ProvenanceRepository.renameFileSpans and markFileSpansDeleted update only eligible spans', () => {
  const db = new MatrixDatabase(':memory:');
  try {
    applyMigrations(db);
    const prov = new ProvenanceRepository(db);
    prov.insertSpan(makeSpan({ id: 's-dirty', filePath: 'src/Old.ts', status: 'DIRTY' }));
    prov.insertSpan(makeSpan({ id: 's-commit', filePath: 'src/Old.ts', status: 'COMMITTED' }));
    prov.insertSpan(makeSpan({ id: 's-over', filePath: 'src/Old.ts', status: 'OVERWRITTEN' }));

    const oldLookup = process.platform === 'win32' ? 'src/old.ts' : 'src/Old.ts';
    assert.equal(prov.renameFileSpans('p1', oldLookup, 'src/New.ts'), 2);
    assert.equal(prov.getFileSpans('p1', 'src/New.ts').length, 2);
    assert.equal(prov.getFileSpans('p1', 'src/Old.ts', true).length, 1);

    assert.equal(prov.markFileSpansDeleted('p1', 'src/New.ts'), 1);
    const remaining = prov.getFileSpans('p1', 'src/New.ts');
    assert.deepEqual(remaining.map((s) => s.id), ['s-commit']);
  } finally {
    db.close();
  }
});

test('ProvenanceRepository.backfillTurnSpanMetadata splits cost proportionally and updates model metadata', () => {
  const db = new MatrixDatabase(':memory:');
  try {
    applyMigrations(db);
    const prov = new ProvenanceRepository(db);
    prov.insertSpan(makeSpan({ id: 's1', turnId: 't-bf', startLine: 1, endLine: 10, costUsd: 0, modelId: 'auto' }));
    prov.insertSpan(makeSpan({ id: 's2', turnId: 't-bf', startLine: 11, endLine: 40, costUsd: 0, modelId: 'auto', status: 'COMMITTED' }));
    prov.insertSpan(makeSpan({ id: 's3', turnId: 't-bf', startLine: 41, endLine: 50, costUsd: 0, modelId: 'auto', status: 'OVERWRITTEN' }));

    const updated = prov.backfillTurnSpanMetadata('t-bf', {
      totalCostUsd: 0.4,
      resolvedModelId: 'claude-sonnet-4',
      upstreamProvider: 'AWS Bedrock',
    });
    assert.equal(updated, 2);

    const all = prov.getFileSpans('p1', 'src/App.ts', true);
    const byId = new Map(all.map((s) => [s.id, s]));
    assert.equal(byId.get('s1')?.costUsd, 0.1);
    assert.equal(byId.get('s2')?.costUsd, 0.3);
    assert.equal(byId.get('s1')?.modelId, 'claude-sonnet-4');
    assert.equal(byId.get('s2')?.upstreamProvider, 'AWS Bedrock');
    assert.equal(byId.get('s3')?.costUsd, 0);
    assert.equal(byId.get('s3')?.modelId, 'auto');
  } finally {
    db.close();
  }
});

test('ProvenanceRepository.getModelAttributionSummary deduplicates overlapping active line ranges', () => {
  const db = new MatrixDatabase(':memory:');
  try {
    applyMigrations(db);
    const prov = new ProvenanceRepository(db);
    prov.insertSpan(makeSpan({
      id: 's1', filePath: 'src/dup.ts', startLine: 1, endLine: 10,
      modelId: 'gemini-2.5-pro', costUsd: 0.1, createdAt: '2026-11-28T10:00:00Z',
    }));
    prov.insertSpan(makeSpan({
      id: 's2', filePath: 'src/dup.ts', startLine: 6, endLine: 15,
      modelId: 'claude-sonnet-4', costUsd: 0.2, createdAt: '2026-11-28T11:00:00Z',
    }));

    const summary = prov.getModelAttributionSummary('p1');
    assert.deepEqual(summary, [
      { modelId: 'claude-sonnet-4', authorType: 'LLM', totalLines: 10, totalCostUsd: 0.2 },
      { modelId: 'gemini-2.5-pro', authorType: 'LLM', totalLines: 5, totalCostUsd: 0.1 },
    ]);
  } finally {
    db.close();
  }
});
