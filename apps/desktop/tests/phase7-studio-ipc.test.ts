/**
 * @fileoverview Tests for Automation Studio multi-step workflow CRUD & coupled cron schedule IPC.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { bootstrapWorkspaceControlPlane } from '../src/server/workspace/workspace-bootstrap.ts';

test('Automation Studio IPC saves 3-step (shell+mcp+agent) workflow and coupled cron schedule', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-p7-studio-'));
  const wsDir = join(dir, 'ws');
  const plane = await bootstrapWorkspaceControlPlane({
    workspaceDir: wsDir,
    globalDbPath: join(dir, 'global.db'),
    masterPassphrase: 'test-passphrase-123',
    enableLiveHardware: false,
  });

  try {
    const savedRes = await plane.router.handle('automations:saveWorkflow', {
      workflow: {
        id: '',
        name: 'Studio 3-Step Pipeline',
        kind: 'automation',
        scope: 'workspace',
        description: 'Shell, MCP, and Agent steps',
        isolation: 'read-only',
        maxBudgetUsd: 0.5,
        maxSteps: 5,
        createdAt: '',
        updatedAt: '',
        steps: [
          { id: 'shell-1', kind: 'shell', command: 'git status --short', when: 'always' },
          { id: 'mcp-2', kind: 'mcp', serverId: 'github', toolName: 'list_issues', args: { state: 'open' }, when: 'on_success' },
          { id: 'agent-3', kind: 'agent', role: 'reviewer', provider: 'groq', modelId: 'openai/gpt-oss-20b', prompt: 'Summarize {{steps.shell-1.output}}', when: 'on_non_empty' },
        ],
      },
    } as never);

    assert.ok(savedRes.workflow.id);
    assert.equal(savedRes.workflow.steps.length, 3);
    assert.equal(savedRes.workflow.steps[2].provider, 'groq');
    assert.equal(savedRes.workflow.steps[2].modelId, 'openai/gpt-oss-20b');

    const fetched = await plane.router.handle('automations:getWorkflow', { workflowId: savedRes.workflow.id } as never);
    assert.equal(fetched.workflow?.name, 'Studio 3-Step Pipeline');
    assert.equal(fetched.workflow?.steps[1].serverId, 'github');

    const listRes = await plane.router.handle('automations:listWorkflows', { includeGlobal: true } as never);
    assert.ok(listRes.workflows.some((w) => w.id === savedRes.workflow.id));

    const schedRes = await plane.router.handle('automations:upsertSchedule', {
      workflowId: savedRes.workflow.id,
      name: 'Studio 3-Step Pipeline Schedule',
      cronExpr: '0 9 * * 1-5',
      enabled: true,
      missedRunPolicy: 'skip',
    } as never);
    assert.equal(schedRes.schedule.workflowId, savedRes.workflow.id);
    assert.equal(schedRes.schedule.cronExpr, '0 9 * * 1-5');

    const schedList = await plane.router.handle('automations:listSchedules', undefined as never);
    assert.ok(schedList.schedules.some((s) => s.id === schedRes.schedule.id));

    const delRes = await plane.router.handle('automations:deleteSchedule', { scheduleId: schedRes.schedule.id } as never);
    assert.equal(delRes.deleted, true);
  } finally {
    plane.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Global workflows and global cron schedules save and run without an open project workspace', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-p7-global-'));
  const prevHome = process.env.USERPROFILE;
  process.env.USERPROFILE = dir;
  const plane = await bootstrapWorkspaceControlPlane({
    workspaceDir: null,
    globalDbPath: join(dir, 'global.db'),
    masterPassphrase: 'test-passphrase-123',
    enableLiveHardware: false,
  });
  const wfId = `test-global-${Date.now().toString(36)}`;

  try {
    const saved = await plane.router.handle('automations:saveWorkflow', {
      workflow: {
        id: wfId, name: 'Global Node Version', kind: 'macro', scope: 'global',
        description: 'Runs node --version globally', isolation: 'shared', maxBudgetUsd: 0, maxSteps: 1,
        createdAt: '', updatedAt: '',
        steps: [{ id: 's1', kind: 'shell', command: 'node --version', when: 'always' }],
      },
    } as never);
    assert.equal(saved.workflow.scope, 'global');

    const fetched = await plane.router.handle('automations:getWorkflow', { workflowId: wfId } as never);
    assert.equal(fetched.workflow?.id, wfId);

    const sched = await plane.router.handle('automations:upsertSchedule', {
      workspaceId: 'global', workflowId: wfId, name: 'Global Schedule',
      cronExpr: '* * * * *', enabled: true, missedRunPolicy: 'catch_up_once',
    } as never);
    assert.equal(sched.schedule.workspaceId, 'global');

    const runs = await plane.cronScheduler.tickOnce(new Date(Date.now() + 90_000));
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, 'COMPLETED');
  } finally {
    await plane.router.handle('automation:delete', { automationId: wfId } as never).catch(() => {});
    plane.close();
    if (prevHome === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevHome;
    rmSync(dir, { recursive: true, force: true });
  }
});
