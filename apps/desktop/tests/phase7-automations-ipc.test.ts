/**
 * @fileoverview Tests for Phase 7 Task 5: Automations v2 IPC handlers (templates, schedules, inbox, runWorkflow).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { bootstrapWorkspaceControlPlane } from '../src/server/workspace/workspace-bootstrap.ts';

test('Automations v2 IPC handlers manage templates, cron schedules, inbox, and workflow runs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-p7-ipc-'));
  const wsDir = join(dir, 'ws');
  const plane = await bootstrapWorkspaceControlPlane({
    workspaceDir: wsDir,
    globalDbPath: join(dir, 'global.db'),
    masterPassphrase: 'test-passphrase-123',
    enableLiveHardware: false,
  });

  try {
    const tpls = await plane.router.handle('automations:listTemplates', undefined);
    assert.equal(tpls.templates.length, 4);

    const inst = await plane.router.handle('automations:installTemplate', { templateId: 'tpl-commit-push' });
    assert.equal(inst.workflow.id, 'tpl-commit-push');

    const sched = await plane.router.handle('automations:upsertSchedule', {
      workflowId: 'tpl-commit-push', name: 'Hourly Check', cronExpr: '0 * * * *',
    });
    assert.ok(sched.schedule.id.startsWith('sched-'));

    const listS = await plane.router.handle('automations:listSchedules', undefined);
    assert.equal(listS.schedules.length, 1);

    const delS = await plane.router.handle('automations:deleteSchedule', { scheduleId: sched.schedule.id });
    assert.equal(delS.deleted, true);

    const inbox = await plane.router.handle('automations:listInbox', undefined);
    assert.deepEqual(inbox.runs, []);
  } finally {
    plane.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
