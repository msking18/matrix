/**
 * @fileoverview Remediation regression tests for `@matrix/storage` covering keyless local turns
 * and atomic IEEE-754-safe period rollups.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ApiKeysRepository,
  applyMigrations,
  MatrixDatabase,
  UsageLedgerRepository,
} from '../src/index.ts';

test('UsageLedgerRepository persists keyless local turns (apiKeyId=null) and rounds period sums', () => {
  const db = new MatrixDatabase(':memory:');
  try {
    applyMigrations(db);
    new ApiKeysRepository(db).upsertKey({
      id: 'k1', provider: 'openai', label: 'Primary', encryptedKey: new Uint8Array([1]),
      keyHint: '...1111', alertThresholdPct: 0.8, hardStopOnLimit: true, status: 'ACTIVE', createdAt: '2026-11-18T00:00:00Z',
    });
    const ledger = new UsageLedgerRepository(db);
    ledger.recordUsage({
      id: 'u-local', timestamp: '2026-11-18T09:00:00Z', dateDay: '2026-11-18', dateMonth: '2026-11',
      projectId: 'p1', conversationNodeId: 'n1', apiKeyId: null, provider: 'ollama',
      requestedModelId: 'qwen2.5-coder:14b', modelId: 'qwen2.5-coder:14b', wasModelSwapped: false,
      role: 'coder', inputTokens: 400, outputTokens: 100, cachedReadTokens: 0, cachedWriteTokens: 0,
      reasoningTokens: 0, totalTokens: 500, costUsd: 0, latencyMs: 120, wasDeadEnd: false,
    });
    ledger.recordUsage({
      id: 'u-k1-a', timestamp: '2026-11-18T10:00:00Z', dateDay: '2026-11-18', dateMonth: '2026-11',
      projectId: 'p1', conversationNodeId: 'n2', apiKeyId: 'k1', provider: 'openai',
      requestedModelId: 'gpt-4.1', modelId: 'gpt-4.1', wasModelSwapped: false,
      role: 'coder', inputTokens: 100, outputTokens: 50, cachedReadTokens: 0, cachedWriteTokens: 0,
      reasoningTokens: 0, totalTokens: 150, costUsd: 0.1, latencyMs: 100, wasDeadEnd: false,
    });
    ledger.recordUsage({
      id: 'u-k1-b', timestamp: '2026-11-18T11:00:00Z', dateDay: '2026-11-18', dateMonth: '2026-11',
      projectId: 'p1', conversationNodeId: 'n3', apiKeyId: 'k1', provider: 'openai',
      requestedModelId: 'gpt-4.1', modelId: 'gpt-4.1', wasModelSwapped: false,
      role: 'coder', inputTokens: 200, outputTokens: 50, cachedReadTokens: 0, cachedWriteTokens: 0,
      reasoningTokens: 0, totalTokens: 250, costUsd: 0.2, latencyMs: 150, wasDeadEnd: false,
    });

    const rows = ledger.listUsageByProject('p1');
    assert.equal(rows.length, 3);
    assert.equal(rows[0]?.apiKeyId, null);
    assert.equal(rows[1]?.apiKeyId, 'k1');
    assert.deepEqual(ledger.getKeyPeriodTotals('k1', '2026-11-18', '2026-11'), {
      dailySpendUsd: 0.3, monthlySpendUsd: 0.3, dailyTokens: 400, monthlyTokens: 400,
    });
  } finally {
    db.close();
  }
});
