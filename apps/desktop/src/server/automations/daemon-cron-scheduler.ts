/**
 * @fileoverview Daemon-level Cron scheduler ticking `AutomationInboxStore` schedules,
 * enforcing `catch_up_once` vs `skip`, and publishing `DaemonEventBus` notifications.
 */
import type { AutomationInboxRun, AutomationScheduleRecord } from '../../../../../packages/shared-types/src/index.ts';
import type { DaemonEventBus } from '../daemon/daemon-event-bus.ts';
import type { AutomationInboxStore } from '../registry/automation-inbox-store.ts';
import { computeNextCronRun } from './cron-parser.helper.ts';
import type { WorkflowRunResult } from './workflow-runner.ts';

export type ScheduledWorkflowExecutor = (schedule: AutomationScheduleRecord) => Promise<WorkflowRunResult>;

/** Evaluates due cron schedules from `global.db` without opening evicted workspace DBs unnecessarily. */
export class DaemonCronScheduler {
  private readonly store: AutomationInboxStore;
  private readonly eventBus: DaemonEventBus;
  private readonly executeSchedule: ScheduledWorkflowExecutor;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;

  constructor(opts: {
    inboxStore: AutomationInboxStore;
    eventBus: DaemonEventBus;
    executeSchedule: ScheduledWorkflowExecutor;
  }) {
    this.store = opts.inboxStore;
    this.eventBus = opts.eventBus;
    this.executeSchedule = opts.executeSchedule;
  }

  start(intervalMs = 30_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tickOnce(); }, Math.max(1000, intervalMs));
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  /** Evaluates all due schedules at `now`, returning recorded inbox runs. */
  async tickOnce(now = new Date()): Promise<AutomationInboxRun[]> {
    if (this.ticking) return [];
    this.ticking = true;
    const recorded: AutomationInboxRun[] = [];
    try {
      const nowIso = now.toISOString();
      const due = this.store.listDueSchedules(nowIso);
      for (const sched of due) {
        const nextRunAt = computeNextCronRun(sched.cronExpr, now, sched.timezone).toISOString();
        const missedMs = now.getTime() - Date.parse(sched.nextRunAt);
        if (sched.missedRunPolicy === 'skip' && missedMs > 120_000) {
          this.store.advanceSchedule(sched.id, null, nextRunAt);
          continue;
        }

        const startedAt = new Date().toISOString();
        this.store.advanceSchedule(sched.id, startedAt, nextRunAt);
        this.eventBus.publish({
          topic: 'automation.run.started',
          source: 'cron-scheduler',
          workspaceId: sched.workspaceId,
          payload: { scheduleId: sched.id, workflowId: sched.workflowId, name: sched.name },
        });

        try {
          const res = await this.executeSchedule(sched);
          const fullSummary = res.stepResults?.length
            ? res.stepResults.map((r) => `[${r.stepId}:${r.status}] ${r.output}`).join('\n\n')
            : res.summary;
          const run = this.store.recordRun({
            scheduleId: sched.id,
            workspaceId: sched.workspaceId,
            workflowId: sched.workflowId,
            workflowName: sched.name,
            status: res.status,
            summary: fullSummary,
            generatedTaskIds: res.generatedTaskIds,
            costUsd: res.costUsd,
            totalTokens: res.totalTokens,
            durationMs: res.durationMs,
            startedAt,
            completedAt: new Date().toISOString(),
          });
          recorded.push(run);
          this.eventBus.publish({
            topic: res.status === 'FAILED' ? 'automation.run.failed' : 'automation.run.completed',
            source: 'cron-scheduler',
            workspaceId: sched.workspaceId,
            payload: { runId: run.id, scheduleId: sched.id, workflowId: sched.workflowId, status: run.status, costUsd: run.costUsd },
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const run = this.store.recordRun({
            scheduleId: sched.id,
            workspaceId: sched.workspaceId,
            workflowId: sched.workflowId,
            workflowName: sched.name,
            status: 'FAILED',
            summary: msg,
            generatedTaskIds: [],
            costUsd: 0,
            totalTokens: 0,
            durationMs: 0,
            startedAt,
            completedAt: new Date().toISOString(),
          });
          recorded.push(run);
          this.eventBus.publish({
            topic: 'automation.run.failed',
            source: 'cron-scheduler',
            workspaceId: sched.workspaceId,
            payload: { runId: run.id, scheduleId: sched.id, error: msg },
          });
        }
      }
      return recorded;
    } finally {
      this.ticking = false;
    }
  }
}
