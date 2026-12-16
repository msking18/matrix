/**
 * @fileoverview Parses Matrix CLI `--output-format stream-json` JSONL trajectories
 * and renders per-model + per-task Markdown benchmark reports.
 */
import type { BenchRunSummary, TaskRunResult, TrajectoryMetrics } from './types.ts';

interface RawStreamEvent {
  eventType?: string;
  toolName?: string;
  payload?: Record<string, unknown>;
}

/** Extracts step count, tool call stats, reminders, token usage, and cost from stream-json JSONL. */
export function parseStreamJsonTrajectory(rawJsonl: string): TrajectoryMetrics {
  const out: TrajectoryMetrics = {
    status: 'UNKNOWN',
    steps: 0,
    toolCalls: 0,
    failedToolCalls: 0,
    remindersFired: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: 0,
  };

  let openToolBurst = false;
  for (const line of rawJsonl.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('{')) continue;
    let evt: RawStreamEvent;
    try {
      evt = JSON.parse(trimmed) as RawStreamEvent;
    } catch {
      continue;
    }
    const t = evt.eventType;
    const p = evt.payload ?? {};

    if (t === 'tool_start') {
      if (!openToolBurst) {
        out.steps += 1;
        openToolBurst = true;
      }
    } else if (t === 'tool_result') {
      openToolBurst = false;
      out.toolCalls += 1;
      if (p.ok === false) out.failedToolCalls += 1;
    } else if (t === 'assistant_delta' || t === 'thought_delta') {
      openToolBurst = false;
    } else if (t === 'status') {
      if (p.state === 'HARNESS_REMINDER') out.remindersFired += 1;
      if (typeof p.status === 'string' && out.status === 'UNKNOWN') out.status = p.status;
    } else if (t === 'turn_completed' || t === 'turn_error' || t === 'turn_aborted') {
      out.status = String(p.status ?? (t === 'turn_completed' ? 'COMPLETED' : t === 'turn_aborted' ? 'ABORTED' : 'FAILED'));
      if (typeof p.resolvedModelId === 'string') out.resolvedModelId = p.resolvedModelId;
      if (typeof p.error === 'string') out.error = p.error;
      out.inputTokens = Number(p.inputTokens ?? out.inputTokens);
      out.outputTokens = Number(p.outputTokens ?? out.outputTokens);
      out.totalTokens = Number(p.totalTokens ?? out.totalTokens);
      out.costUsd = Number(p.costUsd ?? out.costUsd);
      if (out.steps === 0) out.steps = 1;
    }
  }
  return out;
}

function avg(nums: number[]): number {
  return nums.length === 0 ? 0 : nums.reduce((a, b) => a + b, 0) / nums.length;
}

function formatCell(r: TaskRunResult | undefined): string {
  if (!r) return '-';
  if (r.timedOut) return 'TIMEOUT';
  return r.passed ? 'PASS' : 'FAIL';
}

/** Renders a concise Markdown comparison table across models and tasks. */
export function renderMarkdownReport(summary: BenchRunSummary): string {
  const lines: string[] = [
    `# Matrix Stage 1 Local Eval Report (${summary.runId})`,
    '',
    `- **Started:** ${summary.startedAt}`,
    `- **Finished:** ${summary.finishedAt}`,
    `- **Mode:** ${summary.dryRun ? 'Dry Run (unmodified starter repos)' : 'Live Agent Eval'}`,
    '',
    '## Model Summary',
    '',
    '| Model | Pass@1 | Avg Steps | Tool Errors | Reminders | Avg Tokens | Total Cost | Avg Time |',
    '| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
  ];

  for (const m of summary.models) {
    const rows = summary.results.filter((r) => r.modelLabel === m.label);
    const passed = rows.filter((r) => r.passed).length;
    const passPct = rows.length ? Math.round((passed / rows.length) * 100) : 0;
    const avgSteps = avg(rows.map((r) => r.trajectory.steps)).toFixed(1);
    const toolErrs = rows.reduce((s, r) => s + r.trajectory.failedToolCalls, 0);
    const reminders = rows.reduce((s, r) => s + r.trajectory.remindersFired, 0);
    const avgTok = Math.round(avg(rows.map((r) => r.trajectory.totalTokens))).toLocaleString();
    const totalCost = rows.reduce((s, r) => s + r.trajectory.costUsd, 0).toFixed(4);
    const avgSec = (avg(rows.map((r) => r.durationMs)) / 1000).toFixed(1);
    lines.push(`| ${m.label} | ${passed}/${rows.length} (${passPct}%) | ${avgSteps} | ${toolErrs} | ${reminders} | ${avgTok} | $${totalCost} | ${avgSec}s |`);
  }

  lines.push('', '## Per-Task Matrix', '');
  const header = ['Task', ...summary.models.map((m) => m.label)];
  lines.push(`| ${header.join(' | ')} |`);
  lines.push(`| :--- | ${summary.models.map(() => ':---:').join(' | ')} |`);

  for (const taskId of summary.taskIds) {
    const cells = summary.models.map((m) =>
      formatCell(summary.results.find((r) => r.taskId === taskId && r.modelLabel === m.label)),
    );
    lines.push(`| ${taskId} | ${cells.join(' | ')} |`);
  }

  return `${lines.join('\n')}\n`;
}
