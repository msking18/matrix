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

    // Verify background: true shell step + live automation.step.* events on eventBus
    const events: string[] = [];
    const unsub = plane.eventBus.subscribe(['automation.step.*'], (ev) => {
      events.push(ev.topic);
    });
    const bgWf = await plane.router.handle('automations:saveWorkflow', {
      workflow: {
        id: 'bg-test', name: 'Background Shell Test', kind: 'macro', scope: 'workspace',
        description: 'Background shell test', isolation: 'shared', maxBudgetUsd: 0, maxSteps: 1,
        createdAt: '', updatedAt: '',
        steps: [{ id: 'bg-1', kind: 'shell', command: 'node --version', background: true, when: 'always' }],
      },
    } as never);
    const runRes = await plane.router.handle('automations:runWorkflow', { workflowId: bgWf.workflow.id } as never);
    await new Promise((r) => setTimeout(r, 80));
    unsub();
    assert.equal(runRes.status, 'COMPLETED');
    assert.match(runRes.stepResults[0]?.output ?? '', /^Started background task task-/);
    assert.deepEqual(events, ['automation.step.started', 'automation.step.completed']);
  } finally {
    plane.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Windows lock cleanup */ }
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

    // Also verify global agent step does not fail with "No active workspace available for project turn."
    const agId = `test-global-ag-${Date.now().toString(36)}`;
    try {
      await plane.router.handle('automations:saveWorkflow', {
        workflow: {
          id: agId, name: 'Global Agent Test', kind: 'automation', scope: 'global',
          description: 'Runs agent globally', isolation: 'shared', maxBudgetUsd: 0.1, maxSteps: 1,
          createdAt: '', updatedAt: '',
          steps: [{ id: 'ag-1', kind: 'agent', role: 'coder', provider: 'gemini', modelId: 'gemini-2.5-flash', prompt: 'hi', when: 'always' }],
        },
      } as never);
      const agRes = await plane.router.handle('automations:runWorkflow', { workflowId: agId } as never);
      assert.ok(!agRes.summary.includes('No active workspace available for project turn'));
      const leftoverQuickChat = plane.globalRegistry.quickChats.list({ includeArchived: true }).active.filter((c) => c.title === 'Global Automation Run');
      assert.equal(leftoverQuickChat.length, 0);

      plane.globalRegistry.settings.updateGlobalSettings({ globalAutomationNoWorkspaceMode: 'require_workspace' });
      await assert.rejects(() => plane.router.handle('automations:runWorkflow', { workflowId: agId } as never), /require_workspace/);
    } finally {
      await plane.router.handle('automation:delete', { automationId: agId } as never).catch(() => {});
    }
  } finally {
    await plane.router.handle('automation:delete', { automationId: wfId } as never).catch(() => {});
    plane.close();
    if (prevHome === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevHome;
    rmSync(dir, { recursive: true, force: true });
  }
});
