/**
 * @fileoverview Remediation regression tests for `@matrix/memory-bridge` covering missing-DB
 * non-creation and tool-message tail compaction safety.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ChatMessage, CognitiveHandoffPacket } from '../../shared-types/src/index.ts';
import { AgMemorySqliteReader, compactMessagesForTargetWindow } from '../src/index.ts';

test('AgMemorySqliteReader does not create a 0-byte file for a missing DB path', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'matrix-mem-missing-'));
  const missingDbPath = join(tempDir, 'nonexistent.db');
  try {
    const reader = new AgMemorySqliteReader(missingDbPath);
    assert.equal(existsSync(missingDbPath), false);
    const status = reader.getHydratedStatus('/repo');
    assert.equal(status.initialized, false);
    assert.deepEqual(reader.getFileMemories(['src/a.ts']), { nodes: [], deadEnds: [] });
    assert.deepEqual(reader.checkDeadEnds('ECONNREFUSED'), []);
    reader.close();
    assert.equal(existsSync(missingDbPath), false);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('compactMessagesForTargetWindow skips trailing tool messages when fallback-populating empty tail', () => {
  const packet: CognitiveHandoffPacket = {
    activeFeatureGoal: 'Compaction safety',
    previousModelId: 'claude-sonnet-4',
    nextModelId: 'gemini-2.5-flash',
    handoffReason: 'CONTEXT_LIMIT',
    hydratedArchitectureSummaries: [],
    modifiedFilesSummary: [],
    forbiddenDeadEnds: [],
    nextMicroTask: 'Continue safely',
  };
  const huge = 'x'.repeat(20_000);
  const messages: ChatMessage[] = [
    { role: 'system', content: 'You are Matrix coder.' },
    { role: 'user', content: 'Inspect the failing test output.' },
    { role: 'assistant', content: `Calling tool: ${huge}` },
    { role: 'tool', content: `Huge tool log: ${huge}`, toolCallId: 't1', toolName: 'run_command' },
  ];

  const compacted = compactMessagesForTargetWindow(messages, 1_000, packet);
  assert.equal(compacted.wasCompacted, true);
  assert.equal(compacted.messages[0]?.role, 'system');
  assert.equal(compacted.messages[1]?.role, 'system');
  assert.ok(compacted.messages.every((m, idx) => !(idx === 2 && m.role === 'tool')));
  assert.notEqual(compacted.messages.at(-1)?.role, 'tool');
  assert.equal(compacted.messages.at(-1)?.role, 'assistant');
});
