/**
 * @fileoverview Unit tests for discovered model visibility/thinking preferences
 * and conversation turn rollback/revert storage helpers.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ApiKeysRepository,
  applyMigrations,
  deleteTurnsFromIndex,
  getNodeTurnById,
  listTurnsFromIndex,
  markProvenanceRevertedByTurnIds,
  MatrixDatabase,
  ProvenanceRepository,
  TurnsRepository,
} from '../src/index.ts';

function seedKeyAndModels(db: MatrixDatabase): ApiKeysRepository {
  const repo = new ApiKeysRepository(db);
  repo.upsertKey({
    id: 'k-prefs',
    provider: 'openrouter',
    label: 'OpenRouter',
    encryptedKey: new Uint8Array([1, 2, 3]),
    keyHint: '...9999',
    alertThresholdPct: 0.8,
    hardStopOnLimit: true,
    status: 'ACTIVE',
    createdAt: '2026-11-20T00:00:00Z',
  });
  for (const modelId of ['openai/gpt-4o', 'anthropic/claude-3.7', 'google/gemini-2.5']) {
    repo.upsertDiscoveredModel({
      id: `k-prefs::${modelId}`,
      apiKeyId: 'k-prefs',
      provider: 'openrouter',
      modelId,
      displayName: modelId,
      contextWindow: 128000,
      supportsTools: true,
      supportsThinking: true,
      supportsCaching: false,
      supportsVision: true,
      isLoadedInVram: false,
      inputCostPer1mUsd: 1,
      outputCostPer1mUsd: 2,
      cachedReadCostPer1mUsd: 0.2,
      lastDiscoveredAt: '2026-11-20T00:00:00Z',
    });
  }
  return repo;
}

test('discovered_models preserves isVisible and defaultThinkingLevel across re-upsert', () => {
  const db = new MatrixDatabase(':memory:');
  try {
    applyMigrations(db);
    const repo = seedKeyAndModels(db);
    const initial = repo.listDiscoveredModelsByKey('k-prefs');
    assert.equal(initial.length, 3);
    assert.ok(initial.every((m) => m.isVisible === true && m.defaultThinkingLevel === 'auto'));

    assert.equal(
      repo.setModelPreferences('k-prefs::openai/gpt-4o', { isVisible: false, defaultThinkingLevel: 'high' }),
      true,
    );
    assert.equal(repo.setModelPreferences('missing-id', { isVisible: false }), false);

    // Re-discovery upsert must NOT clobber user preferences
    repo.upsertDiscoveredModel({
      ...initial[0],
      id: 'k-prefs::openai/gpt-4o',
      modelId: 'openai/gpt-4o',
      displayName: 'GPT-4o Updated',
      lastDiscoveredAt: '2026-11-21T00:00:00Z',
    });

    const updated = repo.listDiscoveredModelsByKey('k-prefs').find((m) => m.id === 'k-prefs::openai/gpt-4o');
    assert.equal(updated?.displayName, 'GPT-4o Updated');
    assert.equal(updated?.isVisible, false);
    assert.equal(updated?.defaultThinkingLevel, 'high');

    assert.equal(repo.bulkSetModelVisibility('k-prefs', ['k-prefs::google/gemini-2.5']), 3);
    const afterIds = repo.listDiscoveredModelsByKey('k-prefs');
    assert.equal(afterIds.find((m) => m.id === 'k-prefs::google/gemini-2.5')?.isVisible, true);
    assert.equal(afterIds.find((m) => m.id === 'k-prefs::anthropic/claude-3.7')?.isVisible, false);

    assert.equal(repo.bulkSetModelVisibility('k-prefs', 'all'), 3);
    assert.ok(repo.listDiscoveredModelsByKey('k-prefs').every((m) => m.isVisible === true));
    assert.equal(repo.bulkSetModelVisibility('k-prefs', 'none'), 3);
    assert.ok(repo.listDiscoveredModelsByKey('k-prefs').every((m) => m.isVisible === false));
  } finally {
    db.close();
  }
});

test('turns-revert helpers inspect, list DESC, cascade-delete turns, and mark provenance REVERTED', () => {
  const db = new MatrixDatabase(':memory:');
  try {
    applyMigrations(db);
    const turns = new TurnsRepository(db);
    const prov = new ProvenanceRepository(db);

    const t0 = turns.createTurn({ id: 't0', projectId: 'p1', conversationNodeId: 'n1', role: 'user', provider: 'openai', modelId: 'gpt-4o', content: 'first', checkpointId: 'cp-0' });
    const t1 = turns.createTurn({ id: 't1', projectId: 'p1', conversationNodeId: 'n1', role: 'assistant', provider: 'openai', modelId: 'gpt-4o', content: 'second', checkpointId: 'cp-1' });
    const t2 = turns.createTurn({ id: 't2', projectId: 'p1', conversationNodeId: 'n1', role: 'user', provider: 'openai', modelId: 'gpt-4o', content: 'third', checkpointId: 'cp-2' });
    turns.appendEvent({ turnId: t1.id, seq: 1, eventType: 'assistant_delta', payload: { text: 'hi' } });

    prov.insertSpan({
      id: 's1', projectId: 'p1', conversationNodeId: 'n1', turnId: t1.id,
      filePath: 'a.ts', startLine: 1, endLine: 5, lineContentHashes: ['h1'],
      authorType: 'AGENT', memoryNodeIds: [], costUsd: 0, status: 'DIRTY', createdAt: '2026-11-20T00:00:00Z',
    });

    const fetched = getNodeTurnById(db, 'n1', t1.id);
    assert.equal(fetched?.turnIndex, 1);
    assert.equal(fetched?.checkpointId, 'cp-1');

    const desc = listTurnsFromIndex(db, 'n1', 1);
    assert.deepEqual(desc.map((r) => r.id), [t2.id, t1.id]);

    assert.equal(markProvenanceRevertedByTurnIds(db, 'n1', [t1.id, t2.id]), 1);
    const spanRow = db.raw.prepare('SELECT status FROM provenance_spans WHERE id = ?').get('s1') as { status: string };
    assert.equal(spanRow.status, 'REVERTED');

    assert.equal(deleteTurnsFromIndex(db, 'n1', 1), 2);
    assert.equal(turns.listEventsByTurn(t1.id).length, 0);
    assert.deepEqual(turns.listNodeTranscript('n1').map((t) => t.id), [t0.id]);
  } finally {
    db.close();
  }
});
