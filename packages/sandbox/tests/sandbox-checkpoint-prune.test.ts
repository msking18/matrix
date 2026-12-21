/**
 * @fileoverview Checkpoint pruning and cascading CAS blob sweep tests extracted from `sandbox.test.ts`.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { deleteCheckpointDir, pruneWorkspaceCheckpoints, WorkspaceCheckpointer } from '../src/index.ts';

describe('WorkspaceCheckpointer pruning', () => {
  it('prunes older top-level checkpoints while preserving newest N, their sub-checkpoints, and shared CAS blobs', () => {
    const tmpWorkspace = mkdtempSync(path.join(os.tmpdir(), 'matrix-prune-'));
    try {
      const cp = new WorkspaceCheckpointer();
      const mkWithTs = (id: string, content: string, iso: string, subId?: string) => {
        writeFileSync(path.join(tmpWorkspace, 'data.txt'), content, 'utf8');
        cp.createCheckpoint(tmpWorkspace, id);
        const mPath = path.join(tmpWorkspace, '.matrix', 'checkpoints', id, 'manifest.json');
        const m = JSON.parse(readFileSync(mPath, 'utf8')) as Record<string, unknown>;
        m.createdAt = iso;
        writeFileSync(mPath, JSON.stringify(m, null, 2), 'utf8');
        if (subId) {
          cp.createCheckpoint(tmpWorkspace, subId);
          writeFileSync(
            path.join(tmpWorkspace, '.matrix', 'checkpoints', id, 'sub-checkpoints.json'),
            JSON.stringify([subId]),
            'utf8',
          );
        }
      };

      mkWithTs('ckpt-old-1', 'only-in-old-1', '2026-01-01T00:00:00.000Z');
      mkWithTs('ckpt-old-2', 'shared-with-new', '2026-01-02T00:00:00.000Z');
      mkWithTs('ckpt-new-1', 'shared-with-new', '2026-01-03T00:00:00.000Z', 'sub-new-1');
      mkWithTs('ckpt-new-2', 'latest-content', '2026-01-04T00:00:00.000Z');

      const pruneRes = pruneWorkspaceCheckpoints(tmpWorkspace, 2);
      assert.equal(pruneRes.keptCheckpoints, 2);
      assert.equal(pruneRes.removedCheckpoints, 2);
      assert.equal(pruneRes.removedObjects, 1); // 'only-in-old-1' swept; 'shared-with-new' kept
      assert.equal(existsSync(path.join(tmpWorkspace, '.matrix', 'checkpoints', 'ckpt-old-1')), false);
      assert.equal(existsSync(path.join(tmpWorkspace, '.matrix', 'checkpoints', 'ckpt-old-2')), false);
      assert.equal(existsSync(path.join(tmpWorkspace, '.matrix', 'checkpoints', 'ckpt-new-1')), true);
      assert.equal(existsSync(path.join(tmpWorkspace, '.matrix', 'checkpoints', 'sub-new-1')), true);
      assert.equal(existsSync(path.join(tmpWorkspace, '.matrix', 'checkpoints', 'ckpt-new-2')), true);

      // Deleting ckpt-new-1 cascades to sub-new-1 and sweeps its unreferenced blobs
      const delRes = deleteCheckpointDir(tmpWorkspace, 'ckpt-new-1', { sweep: true });
      assert.equal(delRes.removedCheckpoints, 2);
      assert.equal(existsSync(path.join(tmpWorkspace, '.matrix', 'checkpoints', 'sub-new-1')), false);
      assert.ok(delRes.removedObjects >= 1);
    } finally {
      rmSync(tmpWorkspace, { recursive: true, force: true });
    }
  });
});
