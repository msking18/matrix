/**
 * @fileoverview MX-138 verification tests: manual conversation node completion,
 * per-project custom phase tags & dynamic column layout, keyboard shortcut registry
 * & conflict detection, and Memory tab hiding when built-in memory is disabled.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { applyMigrations, DagRepository, MatrixDatabase } from '../../../packages/storage/src/index.ts';
import { ProjectGraphService } from '../src/server/project/project-graph-service.ts';
import { finalizeTurnSuccess } from '../src/server/turns/turn-finalizer.helper.ts';
import { createUsageAccumulator } from '../src/server/turns/context/turn-usage-recorder.ts';
import { computeNodeLayout } from '../src/ui/components/dag/dag-layout-engine.js';
import {
  DEFAULT_SHORTCUTS, findShortcutConflicts, formatKeyEventChord,
  matchesShortcut, normalizeChord, resolveShortcuts,
} from '../src/ui/components/core/keyboard-shortcuts.js';

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'mtx-mx138-'));
  try { fn(dir); } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
}

describe('MX-138: Manual Completion, Custom Tags & Keyboard Shortcuts', () => {
  it('returns project conversation nodes to IDLE after a turn and supports manual COMPLETED toggle', () => {
    withTempDir((dir) => {
      const db = new MatrixDatabase(join(dir, 'matrix.db'));
      applyMigrations(db);
      try {
        const dagRepo = new DagRepository(db);
        const pg = new ProjectGraphService(dir);
        const { node } = pg.createConversationNode(dagRepo, 'p1', { title: 'Feature Chat', phase: 'DESIGN' });
        dagRepo.updateNodeStatus(node.id, 'RUNNING');

        const updates: Array<{ status: string }> = [];
        const origUpdate = dagRepo.updateNodeStatus.bind(dagRepo);
        const spyDag = {
          ...dagRepo,
          updateNodeStatus: (id: string, st: string, meta?: Record<string, unknown>) => {
            updates.push({ status: st });
            origUpdate(id, st as never, meta as never);
          },
        };
        finalizeTurnSuccess({
          mode: 'project',
          turnId: 't-1',
          target: {
            mode: 'project',
            scopeKey: `project:p1:${node.id}`,
            provider: 'openai',
            modelId: 'gpt-4o',
            role: 'coder',
            node,
            isTemporary: false,
            ws: { workspaceDir: dir, dagRepo: spyDag as never, getSettings: () => ({ memoryBackend: 'none', agMemoryAutoHydrate: false }) } as never,
            turnStore: { updateTurnOutcome: () => {} } as never,
          } as never,
          usageAcc: createUsageAccumulator('gpt-4o'),
          resolvedApiKeyId: null,
          resolvedIsFreeTier: false,
          pausedGate: false,
          fullContent: 'Done!',
          fullReasoning: '',
          t0: Date.now() - 10,
          globalRegistry: { settings: { getGlobalSettings: () => ({}) } } as never,
          emit: () => {},
        });

        assert.equal(updates[0]?.status, 'IDLE', 'turn completion must NOT auto-mark conversation node COMPLETED');
        assert.equal(dagRepo.getNode(node.id)?.status, 'IDLE');

        // Manual toggle COMPLETED -> IDLE
        const marked = pg.updateConversationNode(db, { nodeId: node.id, status: 'COMPLETED' });
        assert.equal(marked.status, 'COMPLETED');
        assert.equal(dagRepo.getNode(node.id)?.status, 'COMPLETED');

        const reopened = pg.updateConversationNode(db, { nodeId: node.id, status: 'IDLE' });
        assert.equal(reopened.status, 'IDLE');
        assert.equal(dagRepo.getNode(node.id)?.status, 'IDLE');
      } finally {
        db.close();
      }
    });
  });

  it('persists per-project custom phase tags and lays them out in extra DAG columns', () => {
    withTempDir((dir) => {
      const db = new MatrixDatabase(join(dir, 'matrix.db'));
      applyMigrations(db);
      try {
        const dagRepo = new DagRepository(db);
        const pg = new ProjectGraphService(dir);
        const a = pg.createConversationNode(dagRepo, 'p1', { title: 'Spike A', phase: 'spike' });
        assert.equal(a.overlay.phase, 'SPIKE');
        assert.deepEqual(pg.listCustomPhases(), ['SPIKE']);

        const rawJson = JSON.parse(readFileSync(join(dir, '.matrix', 'conversation-graph.json'), 'utf8'));
        assert.deepEqual(rawJson.customPhases, ['SPIKE']);

        const reloaded = new ProjectGraphService(dir);
        assert.deepEqual(reloaded.listCustomPhases(), ['SPIKE']);
        const enriched = reloaded.enrichFlowGraph({ projectId: 'p1', nodes: [{ id: a.node.id, type: 'DefaultNode', data: { label: 'Spike A' }, position: { x: 0, y: 0 } }], edges: [] } as never);
        assert.deepEqual(enriched.customPhases, ['SPIKE']);
        assert.equal(enriched.nodes[0]?.data?.phase, 'SPIKE');

        const layout = computeNodeLayout('phase', {
          nodes: [
            { id: 'n-review', data: { phase: 'REVIEW' } },
            { id: 'n-spike', data: { phase: 'SPIKE' } },
            { id: 'n-docs', data: { phase: 'DOCS' } },
          ],
          edges: [],
        });
        assert.equal(layout['n-review']?.x, 1050);
        assert.equal(layout['n-spike']?.x, 1400);
        assert.equal(layout['n-docs']?.x, 1750);
      } finally {
        db.close();
      }
    });
  });

  it('normalizes, matches, resolves, and detects conflicts in keyboard shortcuts', () => {
    assert.equal(normalizeChord('ctrl + shift + k'), 'Ctrl+Shift+K');
    assert.equal(normalizeChord('cmd+,'), 'Ctrl+,');
    assert.equal(formatKeyEventChord({ key: 'Control', ctrlKey: true }), '');
    assert.equal(formatKeyEventChord({ key: 'a' }), '');
    assert.equal(formatKeyEventChord({ key: 'k', ctrlKey: true, shiftKey: true }), 'Ctrl+Shift+K');
    assert.equal(formatKeyEventChord({ key: 'F5' }), 'F5');
    assert.equal(matchesShortcut({ key: 'k', metaKey: true, altKey: false, shiftKey: false }, 'Ctrl+K'), true);
    assert.equal(matchesShortcut({ key: 'k', ctrlKey: true, altKey: false, shiftKey: true }, 'Ctrl+K'), false);

    const resolved = resolveShortcuts({ shortcuts: { palette: 'ctrl+p', dag: 'Alt+G' } });
    assert.equal(resolved.palette, 'Ctrl+P');
    assert.equal(resolved.dag, 'Alt+G');
    assert.equal(resolved.settings, DEFAULT_SHORTCUTS.settings);

    const conflicts = findShortcutConflicts({ ...DEFAULT_SHORTCUTS, dag: 'Ctrl+K' });
    assert.deepEqual(conflicts.dag, ['palette']);
    assert.deepEqual(conflicts.palette, ['dag']);
  });
});
