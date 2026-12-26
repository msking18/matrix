/**
 * @fileoverview Unit and integration tests for `@matrix/storage` turn transcripts
 * (`node_turns`, `node_turn_events`, and `TurnsRepository`).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { LLMProviderAdapter, StreamChunk } from '../../shared-types/src/index.ts';
import {
  applyMigrations,
  MatrixDatabase,
  TurnsRepository,
  type PersistedNodeTurn,
} from '../src/index.ts';

function openMigratedMemoryDb(): { db: MatrixDatabase; turns: TurnsRepository } {
  const db = new MatrixDatabase(':memory:');
  applyMigrations(db);
  return { db, turns: new TurnsRepository(db) };
}

test('applyMigrations creates node_turns, node_turn_events, and indexes idempotently', () => {
  const { db } = openMigratedMemoryDb();
  try {
    applyMigrations(db);
    const tables = (db.raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>).map((r) => r.name);
    const indexes = (db.raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as Array<{ name: string }>).map((r) => r.name);
    assert.ok(tables.includes('node_turns'));
    assert.ok(tables.includes('node_turn_events'));
    assert.ok(indexes.includes('idx_node_turns_node'));
    assert.ok(indexes.includes('idx_turn_events_turn'));
  } finally {
    db.close();
  }
});

test('TurnsRepository.createTurn & nextTurnIndex persist defaults, metadata, and per-node sequencing', () => {
  const { db, turns } = openMigratedMemoryDb();
  try {
    assert.equal(turns.nextTurnIndex('node-a'), 0);
    const t0 = turns.createTurn({
      id: 'turn-0', projectId: 'proj-1', conversationNodeId: 'node-a',
      role: 'user', status: 'COMPLETED', provider: 'gemini', modelId: 'gemini-2.5-pro',
      content: 'Refactor parser', attachments: [{ kind: 'file', name: 'parser.ts', path: 'src/parser.ts', sizeBytes: 420, mimeType: 'text/typescript' }],
      skills: ['typescript-pro'], mcpTools: ['read_file'], createdAt: '2026-11-19T10:00:00Z',
    });
    assert.equal(t0.turnIndex, 0);
    assert.equal(turns.nextTurnIndex('node-a'), 1);
    assert.equal(turns.nextTurnIndex('node-b'), 0);

    const t1 = turns.createTurn({
      id: 'turn-1', projectId: 'proj-1', conversationNodeId: 'node-a',
      role: 'assistant', provider: 'gemini', modelId: 'gemini-2.5-pro',
      createdAt: '2026-11-19T10:00:01Z',
    });
    assert.equal(t1.turnIndex, 1);
    assert.equal(t1.status, 'RUNNING');
    assert.equal(t1.content, '');

    const transcript = turns.listNodeTranscript('node-a');
    assert.equal(transcript.length, 2);
    assert.equal(transcript[0]?.attachments[0]?.path, 'src/parser.ts');
    assert.deepEqual(transcript[0]?.skills, ['typescript-pro']);
    assert.deepEqual(transcript[0]?.mcpTools, ['read_file']);
    assert.deepEqual(transcript[1]?.events, []);
  } finally {
    db.close();
  }
});

test('TurnsRepository.appendEvent, listEventsByTurn, and CASCADE foreign keys work properly', () => {
  const { db, turns } = openMigratedMemoryDb();
  try {
    turns.createTurn({
      id: 't-ev', projectId: 'p1', conversationNodeId: 'n1',
      role: 'assistant', provider: 'anthropic', modelId: 'claude-sonnet-4', createdAt: '2026-11-19T10:01:00Z',
    });

    assert.throws(() => turns.appendEvent({
      turnId: 'missing-turn', seq: 0, eventType: 'status', payload: { state: 'error' },
    }), /FOREIGN KEY/);

    turns.appendEvent({ id: 'e3', turnId: 't-ev', seq: 3, eventType: 'assistant_delta', payload: { text: 'Done' }, createdAt: '2026-11-19T10:01:03Z' });
    turns.appendEvent({ id: 'e1', turnId: 't-ev', seq: 1, eventType: 'thought_delta', payload: { text: 'Thinking' }, createdAt: '2026-11-19T10:01:01Z' });
    turns.appendEvent({ id: 'e2', turnId: 't-ev', seq: 2, eventType: 'tool_start', toolName: 'edit_file', payload: { file: 'a.ts' }, createdAt: '2026-11-19T10:01:02Z' });
    turns.appendEvent({ id: 'e4', turnId: 't-ev', seq: 4, eventType: 'tool_diff', toolName: 'edit_file', payload: { added: 3 }, createdAt: '2026-11-19T10:01:04Z' });
    turns.appendEvent({ id: 'e5', turnId: 't-ev', seq: 5, eventType: 'tool_result', toolName: 'edit_file', payload: { ok: true }, createdAt: '2026-11-19T10:01:05Z' });

    const events = turns.listEventsByTurn('t-ev');
    assert.deepEqual(events.map((e) => [e.id, e.seq, e.eventType, e.toolName]), [
      ['e1', 1, 'thought_delta', undefined],
      ['e2', 2, 'tool_start', 'edit_file'],
      ['e3', 3, 'assistant_delta', undefined],
      ['e4', 4, 'tool_diff', 'edit_file'],
      ['e5', 5, 'tool_result', 'edit_file'],
    ]);

    db.raw.prepare('DELETE FROM node_turns WHERE id = ?').run('t-ev');
    assert.equal(turns.listEventsByTurn('t-ev').length, 0);
  } finally {
    db.close();
  }
});

test('TurnsRepository.updateTurnOutcome patches outcome metrics and nullable fields', () => {
  const { db, turns } = openMigratedMemoryDb();
  try {
    turns.createTurn({
      id: 't-up', projectId: 'p1', conversationNodeId: 'n1',
      role: 'assistant', provider: 'gemini', modelId: 'gemini-2.5-flash',
      checkpointId: 'cp-1', createdAt: '2026-11-19T10:02:00Z',
    });
    turns.updateTurnOutcome('t-up', {});
    turns.updateTurnOutcome('t-up', {
      status: 'COMPLETED', provider: 'openai', modelId: 'gpt-5',
      content: 'Implemented feature', reasoningText: 'Step-by-step plan',
      costUsd: 0.042, totalTokens: 1350, completedAt: '2026-11-19T10:02:30Z',
    });

    let [loaded] = turns.listNodeTranscript('n1');
    assert.equal(loaded?.status, 'COMPLETED');
    assert.equal(loaded?.provider, 'openai');
    assert.equal(loaded?.modelId, 'gpt-5');
    assert.equal(loaded?.content, 'Implemented feature');
    assert.equal(loaded?.reasoningText, 'Step-by-step plan');
    assert.equal(loaded?.checkpointId, 'cp-1');
    assert.equal(loaded?.costUsd, 0.042);
    assert.equal(loaded?.totalTokens, 1350);
    assert.equal(loaded?.completedAt, '2026-11-19T10:02:30Z');

    turns.updateTurnOutcome('t-up', { checkpointId: null, reasoningText: null });
    [loaded] = turns.listNodeTranscript('n1');
    assert.equal(loaded?.checkpointId, undefined);
    assert.equal(loaded?.reasoningText, undefined);
  } finally {
    db.close();
  }
});

test('TurnsRepository.insertBatch atomically persists or rolls back promoted turns and events', () => {
  const { db, turns } = openMigratedMemoryDb();
  try {
    turns.insertBatch([]);
    const batch: PersistedNodeTurn[] = [
      {
        id: 'promo-0', projectId: 'p1', conversationNodeId: 'n-promo',
        turnIndex: 0, role: 'user', status: 'COMPLETED', provider: 'gemini', modelId: 'gemini-2.5-pro',
        content: 'Start quick chat chat', attachments: [{ kind: 'auto', name: 'git-diff' }],
        skills: [], mcpTools: [], costUsd: 0, totalTokens: 10, createdAt: '2026-11-19T11:00:00Z',
        completedAt: '2026-11-19T11:00:00Z', events: [],
      },
      {
        id: 'promo-1', projectId: 'p1', conversationNodeId: 'n-promo',
        turnIndex: 1, role: 'assistant', status: 'COMPLETED', provider: 'gemini', modelId: 'gemini-2.5-pro',
        content: 'Response text', reasoningText: 'Reasoned', attachments: [], skills: ['debugger'],
        mcpTools: ['run_command'], checkpointId: 'cp-9', costUsd: 0.015, totalTokens: 450,
        createdAt: '2026-11-19T11:00:01Z', completedAt: '2026-11-19T11:00:05Z',
        events: [
          { id: 'pe-1', turnId: 'promo-1', seq: 0, eventType: 'thought_delta', payload: { text: 'Reasoned' }, createdAt: '2026-11-19T11:00:02Z' },
          { id: 'pe-2', turnId: 'promo-1', seq: 1, eventType: 'status', payload: { state: 'completed' }, createdAt: '2026-11-19T11:00:05Z' },
        ],
      },
    ];
    turns.insertBatch(batch);

    turns.createTurn({
      id: 'other-node-turn', projectId: 'p1', conversationNodeId: 'n-other',
      role: 'user', status: 'COMPLETED', provider: 'gemini', modelId: 'gemini-2.5-pro', content: 'Other',
    });
    assert.deepEqual(turns.listNodeTranscript('n-promo'), batch);

    assert.throws(() => turns.insertBatch([
      { ...batch[0]!, id: 'dup-first', conversationNodeId: 'n-fail' },
      { ...batch[1]!, id: 'promo-1', conversationNodeId: 'n-fail', events: [] },
    ]));
    assert.deepEqual(turns.listNodeTranscript('n-fail'), []);

    const sampleChunk: StreamChunk = { type: 'text', text: 'ok' };
    const adapterShapeCheck: Pick<LLMProviderAdapter, 'chatStream'> = {
      async *chatStream() { yield sampleChunk; },
    };
    assert.equal(typeof adapterShapeCheck.chatStream, 'function');
  } finally {
    db.close();
  }
});
