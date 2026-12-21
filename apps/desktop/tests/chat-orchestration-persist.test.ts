import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyMigrations, DagRepository, MatrixDatabase } from '../../../packages/storage/src/index.ts';
import { ProjectGraphService } from '../src/server/project/project-graph-service.ts';
import { ImpromptuStore } from '../src/server/registry/quick-chat-store.ts';

describe('Per-chat Planner & Sub-Agent model persistence', () => {
  it('persists orchestrationOverride independently per project DAG node', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mx-orch-dag-'));
    const db = new MatrixDatabase(join(dir, 'matrix.db'));
    try {
      applyMigrations(db);
      const dagRepo = new DagRepository(db);
      const graph = new ProjectGraphService(dir);
      const n1 = graph.createConversationNode(dagRepo, 'p1', { title: 'Chat 1', provider: 'anthropic', modelId: 'claude-sonnet-5-5' });
      const n2 = graph.createConversationNode(dagRepo, 'p1', { title: 'Chat 2', provider: 'gemini', modelId: 'gemini-2.5-pro' });

      graph.updateConversationNode(db, {
        nodeId: n1.node.id,
        orchestrationOverride: {
          orchestrator: { provider: 'anthropic', modelId: 'claude-opus-5-5', thinkingLevel: 'high' },
          subAgent: { provider: 'anthropic', modelId: 'claude-haiku-5-5', thinkingLevel: 'low' },
        },
      });

      const reloaded1 = dagRepo.getNode(n1.node.id);
      const reloaded2 = dagRepo.getNode(n2.node.id);
      assert.equal(reloaded1?.orchestrationOverride?.orchestrator?.modelId, 'claude-opus-5-5');
      assert.equal(reloaded1?.orchestrationOverride?.subAgent?.modelId, 'claude-haiku-5-5');
      assert.equal(reloaded2?.orchestrationOverride, undefined);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists orchestrationOverride independently per Quick Chat', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mx-orch-imp-'));
    const db = new MatrixDatabase(join(dir, 'global.db'));
    try {
      const store = new ImpromptuStore(db.raw, join(dir, 'temp'));
      const c1 = store.create({ title: 'QC 1', provider: 'openai', modelId: 'gpt-5' });
      const c2 = store.create({ title: 'QC 2', provider: 'gemini', modelId: 'gemini-2.5-flash' });

      store.update({
        conversationId: c1.id,
        orchestrationOverride: {
          orchestrator: { provider: 'gemini', modelId: 'gemini-2.5-pro', thinkingLevel: 'medium' },
        },
      });

      assert.equal(store.get(c1.id)?.orchestrationOverride?.orchestrator?.modelId, 'gemini-2.5-pro');
      assert.equal(store.get(c2.id)?.orchestrationOverride, undefined);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
