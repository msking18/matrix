/**
 * @fileoverview Tests for Phase 7 Task 3: Cron parser, AutomationInboxStore, and DaemonCronScheduler.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { DaemonEventBus } from '../src/server/daemon/daemon-event-bus.ts';
import { computeNextCronRun, validateCronExpr } from '../src/server/automations/cron-parser.helper.ts';
import { DaemonCronScheduler } from '../src/server/automations/daemon-cron-scheduler.ts';
import { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';

test('Cron parser computes next runs and DaemonCronScheduler enforces catch_up_once vs skip + inbox', async () => {
  assert.equal(validateCronExpr('0 9 * * 1-5'), true);
  assert.equal(validateCronExpr('invalid'), false);
  const next = computeNextCronRun('30 14 * * *', new Date('2026-12-06T10:00:00.000Z'));
  assert.equal(next.toISOString(), '2026-12-06T14:30:00.000Z');

  const reg = new GlobalRegistryService({ globalDbPath: ':memory:', masterPassphrase: 'test-passphrase-123' });
  const bus = new DaemonEventBus();
  const events: string[] = [];
  bus.subscribe('automation.*', (e) => events.push(e.topic));

  try {
    const sCatchUp = reg.automationInbox.upsertSchedule({
      workspaceId: 'ws-1', workflowId: 'tpl-daily-pr-triage', name: 'CatchUp Job',
      cronExpr: '*/5 * * * *', missedRunPolicy: 'catch_up_once',
    });
    const sSkip = reg.automationInbox.upsertSchedule({
      workspaceId: 'ws-1', workflowId: 'tpl-daily-pr-triage', name: 'Skip Job',
      cronExpr: '*/5 * * * *', missedRunPolicy: 'skip',
    });

    // Simulate both missed 10 minutes ago
    const pastIso = new Date(Date.now() - 10 * 60_000).toISOString();
    reg.rawDb.prepare('UPDATE automation_schedules SET next_run_at = ?').run(pastIso);
    assert.equal(reg.automationInbox.hasEnabledSchedules(), true);

    const scheduler = new DaemonCronScheduler({
      inboxStore: reg.automationInbox,
      eventBus: bus,
      executeSchedule: async () => ({
        status: 'COMPLETED',
        summary: 'Triaged 2 PRs',
        costUsd: 0.015,
        totalTokens: 500,
        durationMs: 42,
        stepResults: [],
        generatedTaskIds: ['task-1'],
      }),
    });

    const runs = await scheduler.tickOnce(new Date());
    assert.equal(runs.length, 1);
    assert.equal(runs[0].scheduleId, sCatchUp.id);
    assert.equal(runs[0].costUsd, 0.015);
    assert.deepEqual(events, ['automation.run.started', 'automation.run.completed']);

    const inbox = reg.automationInbox.listInbox({ workspaceId: 'ws-1', unreadOnly: true });
    assert.equal(inbox.length, 1);
    assert.equal(reg.automationInbox.markInboxRead(inbox[0].id), true);
    assert.equal(reg.automationInbox.listInbox({ workspaceId: 'ws-1', unreadOnly: true }).length, 0);
    assert.equal(reg.automationInbox.deleteSchedule(sSkip.id), true);
  } finally {
    reg.close();
  }
});
