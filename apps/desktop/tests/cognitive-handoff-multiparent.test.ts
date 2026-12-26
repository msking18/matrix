/**
 * @fileoverview Tests for token-efficient Multi-Parent Cognitive Handoff, Merge vs Overwrite,
 * Temporary-node directional guards, late-linked active child injection, and `read_parent_context`.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyMigrations, DagRepository, MatrixDatabase, TurnsRepository } from '../../../packages/storage/src/index.ts';
import { ProjectGraphService } from '../src/server/project/project-graph-service.ts';
import { HANDOFF_TOTAL_BUDGET } from '../src/server/project/cognitive-handoff.helper.ts';
import { buildAgentMessages } from '../src/server/turns/agent-turn-fallback.ts';
import { runReadParentContext } from '../src/server/turns/tools/agent-tools-handoff.helper.ts';

function setupWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-handoff-test-'));
  const db = new MatrixDatabase(join(dir, 'matrix.db'));
  applyMigrations(db);
  const projectId = 'proj-handoff';
  const dagRepo = new DagRepository(db);
  const turnsRepo = new TurnsRepository(db);
  const pg = new ProjectGraphService(dir, { dagRepo, projectId });
  return { dir, db, projectId, dagRepo, turnsRepo, pg, cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

describe('Multi-Parent Cognitive Handoff & Long-Horizon DAG', () => {
  it('merges multiple parents within <=1400 char budget, overwrites + unlinks prior edges, and prunes on unlink', () => {
    const env = setupWorkspace();
    try {
      const p1 = env.pg.createConversationNode(env.dagRepo, env.projectId, { title: 'Main', phase: 'DESIGN' }, env.turnsRepo).node;
      const p2 = env.pg.createConversationNode(env.dagRepo, env.projectId, { title: 'Codex Import', phase: 'PLAN' }, env.turnsRepo).node;
      env.turnsRepo.createTurn({ projectId: env.projectId, conversationNodeId: p1.id, role: 'user', status: 'COMPLETED', provider: 'gemini', modelId: 'gemini-2.5-pro', content: 'Build auth API' });
      env.turnsRepo.createTurn({ projectId: env.projectId, conversationNodeId: p1.id, role: 'assistant', status: 'COMPLETED', provider: 'gemini', modelId: 'gemini-2.5-pro', content: 'Auth API ready' });
      env.turnsRepo.createTurn({ projectId: env.projectId, conversationNodeId: p2.id, role: 'user', status: 'COMPLETED', provider: 'openai', modelId: 'gpt-4.1', content: 'Add rate limiter' });
      env.turnsRepo.createTurn({ projectId: env.projectId, conversationNodeId: p2.id, role: 'assistant', status: 'COMPLETED', provider: 'openai', modelId: 'gpt-4.1', content: 'Rate limiter added' });

      const child = env.pg.createConversationNode(env.dagRepo, env.projectId, { title: 'Child', parentNodeId: p1.id }, env.turnsRepo).node;
      // Merge p2 into child
      const merged = env.pg.linkConversationNodes(env.dagRepo, env.projectId, { sourceNodeId: p2.id, targetNodeId: child.id, handoffMode: 'merge' }, env.turnsRepo, env.db);
      assert.ok(merged.handoffMarkdown.length <= HANDOFF_TOTAL_BUDGET);
      assert.match(merged.handoffMarkdown, new RegExp(p1.id));
      assert.match(merged.handoffMarkdown, new RegExp(p2.id));
      assert.equal(env.dagRepo.getWorkspaceGraph(env.projectId).edges.filter((e) => e.targetNodeId === child.id).length, 2);

      // Unlink p1 -> prunes only p1
      env.pg.unlinkConversationNodes(env.db, { sourceNodeId: p1.id, targetNodeId: child.id });
      const afterUnlink = env.dagRepo.getNode(child.id)?.cognitiveHandoffMd ?? '';
      assert.doesNotMatch(afterUnlink, new RegExp(p1.id));
      assert.match(afterUnlink, new RegExp(p2.id));

      // Re-link p1 with overwrite -> unlinks p2 and keeps only p1
      const over = env.pg.linkConversationNodes(env.dagRepo, env.projectId, { sourceNodeId: p1.id, targetNodeId: child.id, handoffMode: 'overwrite' }, env.turnsRepo, env.db);
      assert.deepEqual(over.unlinkedSourceIds, [p2.id]);
      const edgesAfter = env.dagRepo.getWorkspaceGraph(env.projectId).edges.filter((e) => e.targetNodeId === child.id);
      assert.equal(edgesAfter.length, 1);
      assert.equal(edgesAfter[0]?.sourceNodeId, p1.id);
    } finally {
      env.cleanup();
    }
  });

  it('rejects DAG cycles and enforces Temporary -> Persistent directional guard + purge pruning', () => {
    const env = setupWorkspace();
    try {
      const a = env.pg.createConversationNode(env.dagRepo, env.projectId, { title: 'A' }, env.turnsRepo).node;
      const b = env.pg.createConversationNode(env.dagRepo, env.projectId, { title: 'B', parentNodeId: a.id }, env.turnsRepo).node;
      assert.throws(() => env.pg.linkConversationNodes(env.dagRepo, env.projectId, { sourceNodeId: b.id, targetNodeId: a.id }, env.turnsRepo, env.db), /cycle/i);

      const tempA = env.pg.createConversationNode(env.dagRepo, env.projectId, { title: 'TempA', parentNodeId: a.id, isTemporary: true }, env.turnsRepo).node;
      const tempB = env.pg.createConversationNode(env.dagRepo, env.projectId, { title: 'TempB', parentNodeId: tempA.id, isTemporary: true }, env.turnsRepo).node;
      assert.throws(() => env.pg.linkConversationNodes(env.dagRepo, env.projectId, { sourceNodeId: tempA.id, targetNodeId: b.id }, env.turnsRepo, env.db), /Temporary conversation/i);

      // Purge tempA only -> tempB's handoff loses tempA reference
      env.pg.purgeTemporaryNodes(env.db, tempA.id);
      assert.equal(env.dagRepo.getNode(tempA.id), null);
      assert.doesNotMatch(env.dagRepo.getNode(tempB.id)?.cognitiveHandoffMd ?? '', new RegExp(tempA.id));
    } finally {
      env.cleanup();
    }
  });

  it('keeps flat lineage at depth 4, injects late-linked handoffs once in cached history, pins Turn-0 goal, and serves read_parent_context', () => {
    const env = setupWorkspace();
    try {
      const n1 = env.pg.createConversationNode(env.dagRepo, env.projectId, { title: 'N1' }, env.turnsRepo).node;
      env.turnsRepo.createTurn({ projectId: env.projectId, conversationNodeId: n1.id, role: 'user', status: 'COMPLETED', provider: 'gemini', modelId: 'gemini-2.5-pro', content: 'Origin spec from N1' });
      const n2 = env.pg.createConversationNode(env.dagRepo, env.projectId, { title: 'N2', parentNodeId: n1.id }, env.turnsRepo).node;
      const n3 = env.pg.createConversationNode(env.dagRepo, env.projectId, { title: 'N3', parentNodeId: n2.id }, env.turnsRepo).node;
      const n4 = env.pg.createConversationNode(env.dagRepo, env.projectId, { title: 'N4', parentNodeId: n3.id }, env.turnsRepo).node;
      const md4 = env.dagRepo.getNode(n4.id)?.cognitiveHandoffMd ?? '';
      assert.equal((md4.match(/<MATRIX_COGNITIVE_HANDOFF>/g) || []).length, 1);

      // Active child with 10 turns (>8) gets Turn-0 Origin Goal pinned + late-linked parent injected chronologically
      for (let i = 0; i < 5; i += 1) {
        env.turnsRepo.createTurn({ projectId: env.projectId, conversationNodeId: n4.id, role: 'user', status: 'COMPLETED', provider: 'gemini', modelId: 'gemini-2.5-pro', content: i === 0 ? 'Child original goal: refactor router' : `User turn ${i}` });
        env.turnsRepo.createTurn({ projectId: env.projectId, conversationNodeId: n4.id, role: 'assistant', status: 'COMPLETED', provider: 'gemini', modelId: 'gemini-2.5-pro', content: `Reply ${i}` });
      }
      const lateParent = env.pg.createConversationNode(env.dagRepo, env.projectId, { title: 'LateParent' }, env.turnsRepo).node;
      env.turnsRepo.createTurn({ projectId: env.projectId, conversationNodeId: lateParent.id, role: 'user', status: 'COMPLETED', provider: 'gemini', modelId: 'gemini-2.5-pro', content: 'Late parent context message' });
      env.pg.linkConversationNodes(env.dagRepo, env.projectId, { sourceNodeId: lateParent.id, targetNodeId: n4.id, handoffMode: 'merge' }, env.turnsRepo, env.db);

      const tx = env.turnsRepo.listNodeTranscript(n4.id);
      assert.ok(tx.some((t) => t.role === 'system' && t.content.startsWith('[HANDOFF_LINKED]')));
      const msgs = buildAgentMessages(
        { mode: 'project', nodeId: n4.id, prompt: 'Continue work' },
        tx.map((t) => ({ id: t.id, turnIndex: t.turnIndex, role: t.role, status: t.status, provider: t.provider, modelId: t.modelId, content: t.content, createdAt: t.createdAt })),
        { priorBranchContext: env.dagRepo.getNode(n4.id)?.cognitiveHandoffMd, priorBranchUpdatedAt: env.pg.getNodeOverlay(n4.id).handoffUpdatedAt },
      );
      // Turn-0 Origin Goal pinned on first history user turn; late handoff placed on new userMsg (once)
      assert.match(msgs[1]!.content, /\[Origin Goal\]: Child original goal: refactor router/);
      assert.match(msgs[msgs.length - 1]!.content, /<prior_branch_context>/);

      // read_parent_context succeeds for ancestor n1 and blocks unrelated node
      const out = runReadParentContext({ dagRepo: env.dagRepo, turnsRepo: env.turnsRepo, projectId: env.projectId, currentNodeId: n4.id, sourceNodeId: n1.id });
      assert.match(out, /Origin spec from N1/);
      const isolated = env.pg.createConversationNode(env.dagRepo, env.projectId, { title: 'Unrelated' }, env.turnsRepo).node;
      assert.throws(() => runReadParentContext({ dagRepo: env.dagRepo, turnsRepo: env.turnsRepo, projectId: env.projectId, currentNodeId: n4.id, sourceNodeId: isolated.id }), /not a linked upstream/);
    } finally {
      env.cleanup();
    }
  });
});
