/**
 * @fileoverview Quick Chat schema, v1.0.0 legacy-alias removal, `qc-` vs `imp-an-*`
 * prefix routing, and production `seedDemo` hard-block verification tests.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';
import { SubAgentManager } from '../src/server/subagents/subagent-manager.ts';
import { BackgroundTaskManager } from '../src/server/turns/runtime/background-task-manager.ts';
import { WorkspaceRuntime } from '../src/server/workspace/workspace-runtime.ts';
import { bootstrapWorkspaceControlPlane } from '../src/server/workspace/workspace-bootstrap.ts';

describe('MX-141 quick chat schema, removed legacy aliases & prod seedDemo guard', () => {
  it('initializes quick_chat_* tables cleanly with qc- IDs and FK cascade', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mx141-qc-'));
    const dbPath = join(dir, 'global.db');
    try {
      const reg = new GlobalRegistryService({ globalDbPath: dbPath });
      try {
        const tables = (reg.rawDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
        for (const tbl of ['quick_chat_conversations', 'quick_chat_turns', 'quick_chat_events', 'quick_chat_tasks', 'quick_chat_usage_ledger']) {
          assert.equal(tables.includes(tbl), true, `expected ${tbl} table to exist`);
        }
        assert.equal(tables.some((t) => t.startsWith('impromptu_')), false, 'no legacy impromptu_* tables should be created');

        const conv = reg.quickChats.create({ title: 'Modern Chat' });
        assert.equal(conv.id.startsWith('qc-'), true);
        reg.quickChats.createTurn({
          conversationId: conv.id, role: 'user', status: 'COMPLETED', provider: 'gemini',
          modelId: 'gemini-2.5-flash', content: 'hi',
        });
        reg.quickChats.tasks.create(conv.id, { title: 'Verify cascade' });

        assert.equal(reg.quickChats.delete(conv.id).deleted, true);
        assert.equal((reg.rawDb.prepare('SELECT COUNT(*) AS c FROM quick_chat_turns').get() as { c: number }).c, 0);
        assert.equal((reg.rawDb.prepare('SELECT COUNT(*) AS c FROM quick_chat_tasks').get() as { c: number }).c, 0);
      } finally {
        reg.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('treats only qc- IDs as global Quick Chat (not imp-an-* imported node IDs)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mx141-ids-'));
    const globalBg = join(dir, 'global-bg.json');
    const wsDir = join(dir, 'ws');
    try {
      const bg = new BackgroundTaskManager();
      bg.setGlobalStorePath(globalBg);
      bg.setStorePath(join(wsDir, '.matrix', 'background-tasks.json'));
      const qcTask = bg.recordCompletedTask({
        kind: 'shell', command: 'echo qc', title: 'qc', cwd: dir, status: 'completed',
        exitCode: 0, startedAt: '2026-12-26T00:00:00Z', endedAt: '2026-12-26T00:00:01Z',
        stdoutTail: 'qc', stderrTail: '', nodeId: 'qc-xyz',
      });
      const impTask = bg.recordCompletedTask({
        kind: 'shell', command: 'echo imp', title: 'imported', cwd: wsDir, status: 'completed',
        exitCode: 0, startedAt: '2026-12-26T00:00:00Z', endedAt: '2026-12-26T00:00:01Z',
        stdoutTail: 'imp', stderrTail: '', nodeId: 'imp-an-abc123',
      });
      assert.ok(existsSync(globalBg));
      const globalJson = readFileSync(globalBg, 'utf8');
      assert.equal(globalJson.includes(qcTask.id), true);
      assert.equal(globalJson.includes(impTask.id), false);

      const mgr = new SubAgentManager();
      mgr.setGlobalStorePath(join(dir, 'global-sa.json'));
      assert.equal(typeof mgr.setGlobalStorePath, 'function');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exposes quickChat:* IPC channels and rejects removed impromptu:* aliases', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mx141-ipc-'));
    const plane = await bootstrapWorkspaceControlPlane({
      workspaceDir: null,
      globalDbPath: join(dir, 'global.db'),
      seedDemo: false,
      enableLiveHardware: false,
    });
    try {
      const created = await plane.router.handle('quickChat:create', { title: 'Quick Chat v1' });
      assert.equal(created.conversation.id.startsWith('qc-'), true);
      const list = await plane.router.handle('quickChat:list', { includeArchived: false });
      assert.equal(list.active.some((c) => c.id === created.conversation.id), true);

      await assert.rejects(
        () => (plane.router.handle as (ch: string, payload?: unknown) => Promise<unknown>)('impromptu:list', { includeArchived: false }),
      );
      await assert.rejects(
        () => (plane.router.handle as (ch: string, payload?: unknown) => Promise<unknown>)('impromptu:create', { title: 'Removed' }),
      );
    } finally {
      plane.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hard-blocks seedDemo when NODE_ENV or MATRIX_ENV is production', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mx141-prod-'));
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
