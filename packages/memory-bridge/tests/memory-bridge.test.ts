/**
 * @fileoverview Unit and integration tests for `@matrix/memory-bridge` covering
 * direct WAL SQLite hydration, file-anchored lookup, dead-end matching, MCP client
 * forwarding, `<MATRIX_COGNITIVE_HANDOFF>` rendering, and 150K->16K compaction.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { ChatMessage } from '../../shared-types/src/index.ts';
import {
  AgMemoryMcpClient,
  AgMemorySqliteReader,
  compactMessagesForTargetWindow,
  compileCognitiveHandoff,
  formatHandoffMarkdown,
  initAgMemorySchema,
} from '../src/index.ts';
import type { McpMemoryTransport } from '../src/index.ts';
import './memory-bridge-edge.test.ts';
import './project-bootstrap.test.ts';

function seedMemoryDb(db: DatabaseSync): void {
  initAgMemorySchema(db);
  const insertNode = db.prepare(`
    INSERT INTO memory_nodes (id, slug, category, title, summary, tags_json, files_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertNode.run(
    'n-arch-1', 'tech-stack', 'architecture', 'Tech Stack',
    'Node 24 native type-stripping + node:sqlite WAL.', '["node24"]',
    '["packages/memory-bridge/src/index.ts"]', '2026-11-18T10:00:00Z', '2026-11-18T10:00:00Z',
  );
  for (let i = 1; i <= 7; i += 1) {
    insertNode.run(
      `n-sess-${i}`, null, 'session', `Session ${i}`, `Completed step ${i}.`, '["session"]',
      '["packages/memory-bridge/src/cognitive-handoff.ts"]',
      `2026-11-18T10:0${i}:00Z`, `2026-11-18T10:0${i}:00Z`,
    );
  }
  const insertDeadEnd = db.prepare(`
    INSERT INTO dead_ends (id, error_pattern, attempted_solution, root_cause, files_json, kind, constraints_json, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertDeadEnd.run(
    'de-1', 'ECONNREFUSED 127.0.0.1:5432', 'Mocked pg pool globally',
    'Bypassed real container fixture', '["packages/memory-bridge/src/index.ts"]',
    'error_loop', '["Must use testcontainer fixture."]', 'ACTIVE', '2026-11-18T11:00:00Z',
  );
  insertDeadEnd.run(
    'de-2', 'OLD_RESOLVED_ERROR', 'Old workaround', 'Resolved in v2',
    '["packages/memory-bridge/src/index.ts"]', 'error_loop', '[]', 'REOPENED', '2026-11-18T09:00:00Z',
  );
}

test('AgMemorySqliteReader hydrates WAL DB, file memories, and active dead-ends', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'matrix-mem-'));
  const dbPath = join(tempDir, 'project.db');
  try {
    const setupDb = new DatabaseSync(dbPath);
    seedMemoryDb(setupDb);
    setupDb.close();

    const reader = new AgMemorySqliteReader(dbPath);
    const hydrated = reader.getHydratedStatus('D:\\Media\\Projects\\Gemini\\Matrix');
    assert.equal(hydrated.initialized, true);
    assert.equal(hydrated.architectureNodes.length, 1);
    assert.equal(hydrated.architectureNodes[0].slug, 'tech-stack');
    assert.equal(hydrated.recentSessions.length, 5);
    assert.equal(hydrated.recentSessions[0].id, 'n-sess-7');
    assert.equal(hydrated.activeDeadEndsCount, 1);

    const fileMem = reader.getFileMemories(['.\\packages\\memory-bridge\\src\\index.ts']);
    assert.equal(fileMem.nodes.length, 1);
    assert.equal(fileMem.deadEnds.length, 1);
    assert.equal(fileMem.deadEnds[0].id, 'de-1');

    assert.equal(reader.checkDeadEnds('econnrefused').length, 1);
    assert.equal(reader.checkDeadEnds('pg pool').length, 1);
    assert.equal(reader.checkDeadEnds('container fixture').length, 1);
    assert.equal(reader.checkDeadEnds('OLD_RESOLVED_ERROR').length, 0);
    reader.close();
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('AgMemorySqliteReader gracefully handles uninitialized empty database', () => {
  const emptyDb = new DatabaseSync(':memory:');
  const reader = new AgMemorySqliteReader(emptyDb);
  const status = reader.getHydratedStatus('/tmp/empty');
  assert.equal(status.initialized, false);
  assert.deepEqual(status.architectureNodes, []);
  assert.deepEqual(reader.getFileMemories(['src/a.ts']), { nodes: [], deadEnds: [] });
  assert.deepEqual(reader.checkDeadEnds('anything'), []);
  reader.close();
  emptyDb.close();
});

test('AgMemoryMcpClient forwards all 8 MCP tool calls with expected payloads', async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const transport: McpMemoryTransport = {
    async callTool(name, args) {
      calls.push({ name, args });
      return { ok: true, name };
    },
  };
  const client = new AgMemoryMcpClient(transport);
  await client.checkMemoryStatus('/repo');
  await client.saveProjectMemory({ project_path: '/repo', title: 'ADR' });
  await client.searchProjectMemory('/repo', 'vault');
  await client.getFileMemories('/repo', ['src/a.ts']);
  await client.recordDeadEnd({ project_path: '/repo', error_pattern: 'ERR' });
  await client.checkDeadEnds('/repo', 'ERR');
  await client.searchGlobalKnowledge('node:sqlite');
  await client.saveGlobalKnowledge({ title: 'Node 24', category: 'pattern', summary: 'Use .ts' });

  assert.deepEqual(
    calls.map((c) => c.name),
    [
      'check_memory_status', 'save_project_memory', 'search_project_memory',
      'get_file_memories', 'record_dead_end', 'check_dead_ends',
      'search_global_knowledge', 'save_global_knowledge',
    ],
  );
  assert.deepEqual(calls[3].args, { project_path: '/repo', file_paths: ['src/a.ts'] });
});

test('Cognitive handoff compiles, formats, and compacts 150K transcript for 16K window', () => {
  const db = new DatabaseSync(':memory:');
  seedMemoryDb(db);
  const reader = new AgMemorySqliteReader(db);
  const hydrated = reader.getHydratedStatus('/repo');
  const fileMem = reader.getFileMemories(['packages/memory-bridge/src/index.ts']);

  const packet = compileCognitiveHandoff({
    activeFeatureGoal: 'F-06 Memory Bridge & Cognitive Handoff',
    previousModelId: 'claude-sonnet-4',
    nextModelId: 'ollama/qwen2.5-coder:14b',
    handoffReason: '429_QUOTA_FAILOVER',
    architectureNodes: hydrated.architectureNodes,
    dirtyFiles: ['packages/memory-bridge/src/index.ts'],
    fileMemories: fileMem.nodes,
    deadEnds: fileMem.deadEnds,
    nextMicroTask: 'Verify SQLite WAL queries and handoff compaction.',
  });

  const md = formatHandoffMarkdown(packet);
  assert.match(md, /^<MATRIX_COGNITIVE_HANDOFF>/);
  assert.match(md, /<\/MATRIX_COGNITIVE_HANDOFF>$/);
  assert.match(md, /claude-sonnet-4 -> ollama\/qwen2\.5-coder:14b \| Reason: 429_QUOTA_FAILOVER/);
  assert.match(md, /\[dead_end de-1\] Error: `ECONNREFUSED 127\.0\.0\.1:5432`/);

  const staticSys: ChatMessage = { role: 'system', content: 'You are Matrix coder.' };
  const hugeChunk = 'x'.repeat(30_000);
  const messages: ChatMessage[] = [
    staticSys,
    { role: 'user', content: 'Implement memory-bridge.' },
    { role: 'assistant', content: `Planning: ${hugeChunk}` },
    { role: 'tool', content: `Log 1: ${hugeChunk}`, toolCallId: 't1', toolName: 'rg' },
    { role: 'assistant', content: `Inspecting: ${hugeChunk}` },
    { role: 'tool', content: `Log 2: ${hugeChunk}`, toolCallId: 't2', toolName: 'read_file' },
    { role: 'assistant', content: `Drafting: ${hugeChunk}` },
    { role: 'user', content: 'Finish cognitive-handoff tests now.' },
  ];

  const smallPass = compactMessagesForTargetWindow([staticSys, messages[7]], 16_384, packet);
  assert.equal(smallPass.wasCompacted, false);

  const compacted = compactMessagesForTargetWindow(messages, 16_384, packet);
  assert.equal(compacted.wasCompacted, true);
  assert.ok(compacted.estimatedTokensBefore >= 37_500);
  assert.ok(compacted.estimatedTokensAfter <= Math.floor(16_384 * 0.75));
  assert.equal(compacted.messages[0].content, staticSys.content);
  assert.ok(compacted.messages[1].content.includes('<MATRIX_COGNITIVE_HANDOFF>'));
  assert.equal(compacted.messages.at(-1)?.content, 'Finish cognitive-handoff tests now.');

  reader.close();
  db.close();
});
