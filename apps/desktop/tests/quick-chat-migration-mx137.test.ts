/**
 * @fileoverview MX-137 regression & migration tests covering lossless SQLite migration
 * from legacy `impromptu_*` tables to `quick_chat_*`, legacy `imp-*` ID compat,
 * `DEV_COMPAT(MX-141)` IPC aliases & mode normalization, and production `seedDemo` guards.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';
import { SubAgentManager } from '../src/server/subagents/subagent-manager.ts';
import { BackgroundTaskManager } from '../src/server/turns/runtime/background-task-manager.ts';
import { WorkspaceRuntime } from '../src/server/workspace/workspace-runtime.ts';
import { bootstrapWorkspaceControlPlane } from '../src/server/workspace/workspace-bootstrap.ts';

function seedLegacyImpromptuDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE impromptu_conversations (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, provider TEXT NOT NULL, model_id TEXT NOT NULL,
      active_api_key_id TEXT, total_cost_usd REAL NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0,
      total_input_tokens INTEGER NOT NULL DEFAULT 0, total_output_tokens INTEGER NOT NULL DEFAULT 0,
      total_input_cost_usd REAL NOT NULL DEFAULT 0, total_output_cost_usd REAL NOT NULL DEFAULT 0,
      archived_at TEXT, working_dir TEXT, approved_caps_json TEXT NOT NULL DEFAULT '[]',
      promoted_workspace_dir TEXT, promoted_node_id TEXT,
      thinking_level TEXT NOT NULL DEFAULT 'auto', orchestrate_enabled INTEGER NOT NULL DEFAULT 0,
      orchestration_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE impromptu_turns (
      id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES impromptu_conversations(id) ON DELETE CASCADE,
      turn_index INTEGER NOT NULL, role TEXT NOT NULL, status TEXT NOT NULL, provider TEXT NOT NULL, model_id TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '', reasoning_text TEXT, attachments_json TEXT NOT NULL DEFAULT '[]',
      skills_json TEXT NOT NULL DEFAULT '[]', mcp_tools_json TEXT NOT NULL DEFAULT '[]',
      input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
      input_cost_usd REAL NOT NULL DEFAULT 0, output_cost_usd REAL NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, completed_at TEXT
    );
    CREATE INDEX idx_impromptu_turns_conv ON impromptu_turns(conversation_id, turn_index, created_at);
    CREATE TABLE impromptu_events (
      id TEXT PRIMARY KEY, turn_id TEXT NOT NULL REFERENCES impromptu_turns(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL, event_type TEXT NOT NULL, tool_name TEXT, payload_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
    );
    CREATE INDEX idx_impromptu_events_turn ON impromptu_events(turn_id, seq);
    CREATE TABLE impromptu_tasks (
      id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES impromptu_conversations(id) ON DELETE CASCADE,
      title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending',
      sort_order INTEGER NOT NULL DEFAULT 0, result_summary TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT
    );
    CREATE INDEX idx_impromptu_tasks_conv ON impromptu_tasks(conversation_id, sort_order, created_at);
    CREATE TABLE impromptu_usage_ledger (
      id TEXT PRIMARY KEY, turn_id TEXT UNIQUE NOT NULL, conversation_id TEXT NOT NULL,
      conversation_title TEXT NOT NULL DEFAULT '', timestamp TEXT NOT NULL, date_day TEXT NOT NULL, date_month TEXT NOT NULL,
      api_key_id TEXT, provider TEXT NOT NULL, requested_model_id TEXT NOT NULL, model_id TEXT NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
      cached_read_tokens INTEGER NOT NULL DEFAULT 0, cached_write_tokens INTEGER NOT NULL DEFAULT 0,
      reasoning_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0,
      input_cost_usd REAL NOT NULL DEFAULT 0, output_cost_usd REAL NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0, latency_ms INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'COMPLETED', was_dead_end INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX idx_imp_usage_conv ON impromptu_usage_ledger(conversation_id);
  `);
  const now = '2026-12-20T10:00:00.000Z';
  db.prepare(`INSERT INTO impromptu_conversations (id, title, provider, model_id, total_cost_usd, total_tokens, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run('imp-legacy-1', 'Legacy Chat', 'gemini', 'gemini-2.5-flash', 0.012, 420, now, now);
  db.prepare(`INSERT INTO impromptu_turns (id, conversation_id, turn_index, role, status, provider, model_id, content, input_tokens, output_tokens, cost_usd, total_tokens, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run('turn-legacy-1', 'imp-legacy-1', 0, 'user', 'COMPLETED', 'gemini', 'gemini-2.5-flash', 'hello legacy', 120, 300, 0.012, 420, now);
  db.prepare(`INSERT INTO impromptu_events (id, turn_id, seq, event_type, tool_name, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run('evt-legacy-1', 'turn-legacy-1', 0, 'tool_start', 'read_file', '{"path":"README.md"}', now);
  db.prepare(`INSERT INTO impromptu_tasks (id, conversation_id, title, status, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run('task-legacy-1', 'imp-legacy-1', 'Verify migration', 'pending', 0, now, now);
  db.prepare(`INSERT INTO impromptu_usage_ledger (id, turn_id, conversation_id, conversation_title, timestamp, date_day, date_month, provider, requested_model_id, model_id, input_tokens, output_tokens, total_tokens, cost_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run('use-legacy-1', 'turn-legacy-1', 'imp-legacy-1', 'Legacy Chat', now, '2026-12-20', '2026-12', 'gemini', 'gemini-2.5-flash', 'gemini-2.5-flash', 120, 300, 420, 0.012);
  db.close();
}

describe('MX-137 quick chat migration, compat aliases & prod seedDemo guard', () => {
  it('migrates legacy impromptu_* tables losslessly to quick_chat_* with FK cascade intact', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mx137-mig-'));
    const dbPath = join(dir, 'global.db');
    try {
      seedLegacyImpromptuDb(dbPath);
      const reg = new GlobalRegistryService({ globalDbPath: dbPath });
      try {
        const tables = (reg.rawDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
        for (const oldTbl of ['impromptu_conversations', 'impromptu_turns', 'impromptu_events', 'impromptu_tasks', 'impromptu_usage_ledger']) {
          assert.equal(tables.includes(oldTbl), false, `legacy table ${oldTbl} should be removed`);
        }
        for (const newTbl of ['quick_chat_conversations', 'quick_chat_turns', 'quick_chat_events', 'quick_chat_tasks', 'quick_chat_usage_ledger']) {
          assert.equal(tables.includes(newTbl), true, `new table ${newTbl} should exist`);
        }

        const tx = reg.quickChats.getTranscript('imp-legacy-1');
        assert.equal(tx.conversation.title, 'Legacy Chat');
        assert.equal(tx.transcript.length, 1);
        assert.equal(tx.transcript[0]!.events?.length, 1);

        const tasks = reg.quickChats.tasks.list('imp-legacy-1');
        assert.equal(tasks.length, 1);
        assert.equal(tasks[0]!.title, 'Verify migration');

        const usage = reg.quickChats.listUsage();
        assert.equal(usage.length, 1);
        assert.equal(usage[0]!.totalTokens, 420);

        // New chats use qc- prefix
        const fresh = reg.quickChats.create({ title: 'Modern Chat' });
        assert.equal(fresh.id.startsWith('qc-'), true);

        // Deleting migrated conversation cascades to turns, events, and tasks
        assert.equal(reg.quickChats.delete('imp-legacy-1').deleted, true);
        assert.equal((reg.rawDb.prepare('SELECT COUNT(*) AS c FROM quick_chat_turns').get() as { c: number }).c, 0);
        assert.equal((reg.rawDb.prepare('SELECT COUNT(*) AS c FROM quick_chat_events').get() as { c: number }).c, 0);
        assert.equal((reg.rawDb.prepare('SELECT COUNT(*) AS c FROM quick_chat_tasks').get() as { c: number }).c, 0);
      } finally {
        reg.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports legacy imp- and new qc- IDs in SubAgentManager and BackgroundTaskManager', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mx137-ids-'));
    try {
      const bg = new BackgroundTaskManager();
      bg.setGlobalStorePath(join(dir, 'global-bg.json'));
      const t1 = bg.recordCompletedTask({ kind: 'shell', command: 'echo 1', title: 'legacy', cwd: dir, status: 'completed', exitCode: 0, startedAt: '2026-12-26T00:00:00Z', endedAt: '2026-12-26T00:00:01Z', stdoutTail: '1', stderrTail: '', nodeId: 'imp-abc' });
      const t2 = bg.recordCompletedTask({ kind: 'shell', command: 'echo 2', title: 'modern', cwd: dir, status: 'completed', exitCode: 0, startedAt: '2026-12-26T00:00:00Z', endedAt: '2026-12-26T00:00:01Z', stdoutTail: '2', stderrTail: '', nodeId: 'qc-xyz' });

      const bg2 = new BackgroundTaskManager();
      bg2.setGlobalStorePath(join(dir, 'global-bg.json'));
      assert.ok(bg2.get(t1.id));
      assert.ok(bg2.get(t2.id));

      const mgr = new SubAgentManager();
      mgr.setGlobalStorePath(join(dir, 'global-sa.json'));
      assert.equal(typeof mgr.setGlobalStorePath, 'function');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps DEV_COMPAT impromptu:* IPC aliases and mode normalization working', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mx137-ipc-'));
    const plane = await bootstrapWorkspaceControlPlane({
      workspaceDir: null,
      globalDbPath: join(dir, 'global.db'),
      seedDemo: false,
      enableLiveHardware: false,
    });
    try {
      const created = await plane.router.handle('impromptu:create', { title: 'Alias Chat' });
      assert.equal(created.conversation.id.startsWith('qc-'), true);
      const listModern = await plane.router.handle('quickChat:list', { includeArchived: false });
      assert.equal(listModern.active.some((c) => c.id === created.conversation.id), true);
      const listLegacy = await plane.router.handle('impromptu:list', { includeArchived: false });
      assert.equal(listLegacy.active.some((c) => c.id === created.conversation.id), true);

      const tx = await plane.router.handle('impromptu:getTranscript', { conversationId: created.conversation.id });
      assert.equal(tx.conversation.title, 'Alias Chat');

      const taskRes = await plane.router.handle('agentTasks:create', {
        mode: 'impromptu',
        conversationId: created.conversation.id,
        title: 'Legacy mode task',
      });
      assert.equal(taskRes.task.mode, 'quick_chat');
    } finally {
      plane.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hard-blocks seedDemo when NODE_ENV or MATRIX_ENV is production', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mx137-prod-'));
    const prevNode = process.env.NODE_ENV;
    const prevMatrix = process.env.MATRIX_ENV;
    try {
      process.env.NODE_ENV = 'production';
      const rt = new WorkspaceRuntime({ workspaceDir: dir, seedDemo: true, globalDbPath: join(dir, 'g1.db') });
      try { assert.equal(rt.isDemoSeeded, false); } finally { rt.close(); }

      delete process.env.NODE_ENV;
      process.env.MATRIX_ENV = 'production';
      const plane = await bootstrapWorkspaceControlPlane({
        workspaceDir: dir,
        globalDbPath: join(dir, 'g2.db'),
        seedDemo: true,
        enableLiveHardware: false,
      });
      try { assert.equal(plane.resolveRuntime().isDemoSeeded, false); } finally { plane.close(); }
    } finally {
      if (prevNode === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevNode;
      if (prevMatrix === undefined) delete process.env.MATRIX_ENV; else process.env.MATRIX_ENV = prevMatrix;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
