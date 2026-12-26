/**
 * @fileoverview Tests for CAS pre-edit snapshots, auto-delete on turn revert,
 * retention settings validation, cross-project boot cleanup, and manual cleanup IPC.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { WorkspaceCheckpointer } from '../../../packages/sandbox/src/index.ts';
import { applySettingsPatch, DEFAULT_MATRIX_SETTINGS } from '../src/server/registry/matrix-settings.helper.ts';
import { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';
import { rollbackFileSnapshots, snapshotPreEditFailClosed, type FileSnapshotEntry } from '../src/server/turns/tools/tool-snapshot.helper.ts';
import { registerSubCheckpoint, revertConversationToTurn } from '../src/server/turns/turn-revert-service.ts';
import { cleanupRegisteredProjectCheckpoints } from '../src/server/workspace/checkpoint-cleanup.helper.ts';
import { bootstrapWorkspaceControlPlane } from '../src/server/workspace/workspace-bootstrap.ts';

describe('Checkpoint Optimization & Retention', () => {
  it('stores hash-backed CAS snapshots in files.json and supports legacy contentBase64 fallback', () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), 'matrix-snap-'));
    try {
      const target = path.join(ws, 'hello.txt');
      writeFileSync(target, 'original-v1', 'utf8');
      snapshotPreEditFailClosed(ws, 'ckpt-a', 'hello.txt', target);

      const snapPath = path.join(ws, '.matrix', 'checkpoints', 'ckpt-a', 'files.json');
      const entries = JSON.parse(readFileSync(snapPath, 'utf8')) as FileSnapshotEntry[];
      assert.equal(entries.length, 1);
      assert.equal(entries[0]?.existed, true);
      assert.match(entries[0]?.sha256 ?? '', /^[0-9a-f]{64}$/);
      assert.equal(entries[0]?.contentBase64, undefined);

      writeFileSync(target, 'edited-v2', 'utf8');
      const rb = rollbackFileSnapshots(ws, 'ckpt-a');
      assert.equal(rb.restored, 1);
      assert.equal(readFileSync(target, 'utf8'), 'original-v1');

      // Legacy contentBase64 fallback
      const legacyDir = path.join(ws, '.matrix', 'checkpoints', 'ckpt-legacy');
      mkdirSync(legacyDir, { recursive: true });
      writeFileSync(
        path.join(legacyDir, 'files.json'),
        JSON.stringify([{ filePath: 'hello.txt', existed: true, contentBase64: Buffer.from('legacy-v0', 'utf8').toString('base64') }]),
        'utf8',
      );
      const rbLegacy = rollbackFileSnapshots(ws, 'ckpt-legacy');
      assert.equal(rbLegacy.restored, 1);
      assert.equal(readFileSync(target, 'utf8'), 'legacy-v0');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('auto-deletes reverted checkpoints, child sub-checkpoints, and orphaned blobs on revertConversationToTurn', async () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), 'matrix-revert-del-'));
    const globalDb = path.join(ws, '.matrix', 'global-test.db');
    const cp = await bootstrapWorkspaceControlPlane({ workspaceDir: ws, globalDbPath: globalDb });
    try {
      const rt = cp.resolveRuntime();
      const nodeId = 'node-revert-1';
      rt.dagRepo.createNode({
        id: nodeId,
        projectId: cp.projectId,
        nodeType: 'IMPLEMENTATION',
        title: 'Revert Test',
        role: 'coder',
        activeProvider: 'gemini',
        activeModelId: 'gemini-2.5-flash',
        memoryNodeIds: [],
        status: 'IDLE',
        createdAt: new Date().toISOString(),
      });

      const fileA = path.join(ws, 'a.txt');
      writeFileSync(fileA, 'before-turn-1', 'utf8');
      snapshotPreEditFailClosed(ws, 'ckpt-turn-1', 'a.txt', fileA);
      writeFileSync(fileA, 'after-turn-1', 'utf8');

      // Sub-agent checkpoint attached to turn-1
      new WorkspaceCheckpointer().createCheckpoint(ws, 'ckpt-sub-1');
      registerSubCheckpoint(ws, 'ckpt-turn-1', 'ckpt-sub-1');

      const turn = rt.turnsRepo.createTurn({
        projectId: cp.projectId,
        conversationNodeId: nodeId,
        role: 'user',
        provider: 'gemini',
        modelId: 'gemini-2.5-flash',
        content: 'edit a.txt',
        status: 'COMPLETED',
        checkpointId: 'ckpt-turn-1',
      });

      const res = await revertConversationToTurn(
        {
          db: rt.db,
          workspaceDir: ws,
          dagRepo: rt.dagRepo,
          quickChatStore: cp.globalRegistry.quickChats,
          turnRunner: cp.turnRunner,
        },
        { mode: 'project', nodeId, targetTurnId: turn.id },
      );

      assert.equal(res.ok, true);
      assert.equal(readFileSync(fileA, 'utf8'), 'before-turn-1');
      assert.equal(existsSync(path.join(ws, '.matrix', 'checkpoints', 'ckpt-turn-1')), false);
      assert.equal(existsSync(path.join(ws, '.matrix', 'checkpoints', 'ckpt-sub-1')), false);
    } finally {
      cp.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('validates checkpointRetentionCount and checkpointCleanupMode settings', () => {
    assert.equal(DEFAULT_MATRIX_SETTINGS.checkpointRetentionCount, 50);
    assert.equal(DEFAULT_MATRIX_SETTINGS.checkpointCleanupMode, 'auto');

    const patched = applySettingsPatch(DEFAULT_MATRIX_SETTINGS, { checkpointRetentionCount: 15, checkpointCleanupMode: 'manual' }, true);
    assert.equal(patched.checkpointRetentionCount, 15);
    assert.equal(patched.checkpointCleanupMode, 'manual');

    assert.throws(() => applySettingsPatch(DEFAULT_MATRIX_SETTINGS, { checkpointRetentionCount: -1 }, true));
    assert.throws(() => applySettingsPatch(DEFAULT_MATRIX_SETTINGS, { checkpointRetentionCount: 1001 }, true));
  });

  it('performs cross-project checkpoint cleanup respecting per-project retention overrides and manual IPC', async () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'matrix-xproj-'));
    const ws1 = path.join(tmpRoot, 'proj-1');
    const ws2 = path.join(tmpRoot, 'proj-2');
    mkdirSync(ws1, { recursive: true });
    mkdirSync(ws2, { recursive: true });
    const globalDb = path.join(tmpRoot, 'global.db');

    const reg = new GlobalRegistryService({ globalDbPath: globalDb });
    try {
      reg.settings.updateGlobalSettings({ checkpointRetentionCount: 2, checkpointCleanupMode: 'manual' });
      reg.syncWorkspaceOpened(ws1, 'proj-1');
      reg.syncWorkspaceOpened(ws2, 'proj-2');

      // Per-project override on ws2 keeps only 1
      mkdirSync(path.join(ws2, '.matrix'), { recursive: true });
      writeFileSync(path.join(ws2, '.matrix', 'settings.json'), JSON.stringify({ projectOverrides: { checkpointRetentionCount: 1 } }), 'utf8');

      const checkpointer = new WorkspaceCheckpointer();
      for (let i = 1; i <= 4; i++) {
        writeFileSync(path.join(ws1, 'f.txt'), `p1-${i}`, 'utf8');
        checkpointer.createCheckpoint(ws1, `ckpt-${i}`);
        const m1 = path.join(ws1, '.matrix', 'checkpoints', `ckpt-${i}`, 'manifest.json');
        const j1 = JSON.parse(readFileSync(m1, 'utf8')) as Record<string, unknown>;
        j1.createdAt = `2026-01-0${i}T00:00:00.000Z`;
        writeFileSync(m1, JSON.stringify(j1), 'utf8');

        writeFileSync(path.join(ws2, 'f.txt'), `p2-${i}`, 'utf8');
        checkpointer.createCheckpoint(ws2, `ckpt-${i}`);
        const m2 = path.join(ws2, '.matrix', 'checkpoints', `ckpt-${i}`, 'manifest.json');
        const j2 = JSON.parse(readFileSync(m2, 'utf8')) as Record<string, unknown>;
        j2.createdAt = `2026-01-0${i}T00:00:00.000Z`;
        writeFileSync(m2, JSON.stringify(j2), 'utf8');
      }

      const summary = cleanupRegisteredProjectCheckpoints(reg);
      assert.equal(summary.scannedWorkspaces, 2);
      assert.equal(summary.cleanedWorkspaces, 2);
      assert.equal(summary.removedCheckpoints, 5); // ws1 removed 2 (kept 2), ws2 removed 3 (kept 1)
    } finally {
      reg.close();
    }

    // Now test auto cleanup on boot & manual IPC
    const reg2 = new GlobalRegistryService({ globalDbPath: globalDb });
    try {
      reg2.settings.updateGlobalSettings({ checkpointRetentionCount: 1, checkpointCleanupMode: 'auto' });
    } finally {
      reg2.close();
    }

    const cp = await bootstrapWorkspaceControlPlane({ workspaceDir: ws1, globalDbPath: globalDb });
    try {
      await new Promise((r) => setTimeout(r, 40));
      // Boot auto-cleanup pruned ws1 and ws2 down to 1 checkpoint each
      assert.equal(existsSync(path.join(ws1, '.matrix', 'checkpoints', 'ckpt-3')), false);
      assert.equal(existsSync(path.join(ws1, '.matrix', 'checkpoints', 'ckpt-4')), true);

      const ipcRes = await cp.router.handle('checkpoints:cleanup', { scope: 'all' });
      assert.equal(ipcRes.scannedWorkspaces, 2);
      assert.equal(ipcRes.removedCheckpoints, 0);
    } finally {
      cp.close();
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
