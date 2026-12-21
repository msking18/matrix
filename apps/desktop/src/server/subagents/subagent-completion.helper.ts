/**
 * @fileoverview Sub-agent completion receipts, issue detection, compact tool-output
 * formatting, and `2b` (per-agent) -> `2a` (consolidated batch) continuation prompts.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { SubAgentRunView } from '../../ipc/rules-subagent-contracts.ts';

/** Structured completion confirmation returned by a sub-agent to its parent. */
export interface SubAgentCompletionReceipt {
  subagentId: string;
  parentNodeId: string;
  batchId: string;
  role: string;
  task: string;
  status: SubAgentRunView['status'];
  ok: boolean;
  editedFiles: string[];
  stepsExecuted: number;
  summaryExcerpt: string;
  issuesDetected: string[];
  error?: string;
  outputArtifactId?: string;
  completedAt: string;
}

/** Aggregated progress & receipts for a parent node's sub-agent batch. */
export interface SubAgentBatchStatus {
  batchId: string;
  parentNodeId: string;
  totalInBatch: number;
  completedCount: number;
  failedCount: number;
  remainingCount: number;
  batchComplete: boolean;
  allReceipts: SubAgentCompletionReceipt[];
}

const CODE_OR_JSON_RE = /\.(json|py|ts|tsx|js|jsx|mjs|cjs|css|html|yaml|yml|toml)$/i;

/** Inspects a finished sub-agent run and its edited files for actionable issues. */
export function detectSubAgentIssues(run: SubAgentRunView, res: Record<string, unknown>, workspaceDir?: string): string[] {
  const issues: string[] = [];
  if (run.status !== 'COMPLETED') issues.push(`Sub-agent ended with status ${run.status}${run.error ? `: ${run.error}` : ''}`);
  if (run.role === 'coder' && run.editedFiles.length === 0 && run.status === 'COMPLETED') {
    const usedShell = run.steps.some((s) => s.toolName === 'run_shell');
    issues.push(usedShell
      ? 'Coder sub-agent recorded 0 file-edit tool calls (files may have been written via run_shell).'
      : 'Coder sub-agent completed with 0 edited files.');
  }
  const failedSteps = run.steps.filter((s) => s.ok === false);
  if (failedSteps.length > 0) issues.push(`${failedSteps.length} tool step(s) failed during execution.`);
  if (run.steps.some((s) => /REQUIRE_ELEVATION|ELEVATION REQUIRED/i.test(s.text))) {
    issues.push('Sub-agent hit sandbox elevation requirement on shell command.');
  }
  if (workspaceDir) {
    const root = resolve(workspaceDir);
    for (const rel of run.editedFiles.slice(0, 6)) {
      if (!CODE_OR_JSON_RE.test(rel)) continue;
      try {
        const abs = join(root, rel);
        if (existsSync(abs)) {
          const head = readFileSync(abs, 'utf8').slice(0, 80).trimStart();
          if (head.startsWith('```')) issues.push(`File "${rel}" starts with markdown code fences (\`\`\`).`);
        }
      } catch { /* ignore unreadable */ }
    }
  }
  if (res.ok === false && !issues.length && typeof res.error === 'string') issues.push(res.error);
  return issues;
}

/** Builds a bounded completion receipt for a finished sub-agent run. */
export function buildCompletionReceipt(
  run: SubAgentRunView,
  res: Record<string, unknown>,
  batchId: string,
  workspaceDir?: string,
): SubAgentCompletionReceipt {
  const rawSummary = (run.summary || (typeof res.summary === 'string' ? res.summary : '') || '').replace(/\s+/g, ' ').trim();
  return {
    subagentId: run.subagentId,
    parentNodeId: run.parentNodeId,
    batchId,
    role: run.role,
    task: run.task.slice(0, 220),
    status: run.status,
    ok: run.status === 'COMPLETED',
    editedFiles: [...run.editedFiles],
    stepsExecuted: Number(res.stepsExecuted ?? run.steps.length ?? 0),
    summaryExcerpt: rawSummary.length <= 2000 ? rawSummary : `${rawSummary.slice(0, 1997)}...`,
    issuesDetected: detectSubAgentIssues(run, res, workspaceDir),
    ...(run.outputArtifactId ? { outputArtifactId: run.outputArtifactId } : {}),
    ...(run.error ? { error: run.error } : {}),
    completedAt: run.completedAt || new Date().toISOString(),
  };
}

/** Formats a compact `< 2000` char JSON tool result for `spawn_subagent` so small-context models never overflow. */
export function compactSubAgentToolOutput(
  res: Record<string, unknown>,
  receipt: SubAgentCompletionReceipt,
  batchStatus?: SubAgentBatchStatus,
): string {
  const payload = {
    ok: receipt.ok,
    status: receipt.status,
    subagentId: receipt.subagentId,
    childNodeId: res.childNodeId ?? receipt.subagentId,
    checkpointId: res.checkpointId,
    provider: receipt.editedFiles.length ? res.provider : res.provider,
    modelId: res.modelId,
    role: receipt.role,
    editedFiles: receipt.editedFiles,
    issuesDetected: receipt.issuesDetected,
    ...(receipt.outputArtifactId ? { outputArtifactId: receipt.outputArtifactId } : res.outputArtifactId ? { outputArtifactId: res.outputArtifactId } : {}),
    summary: receipt.summaryExcerpt.slice(0, 1600),
    ...(typeof res.reasoningText === 'string' && res.reasoningText ? { reasoningText: res.reasoningText.slice(0, 400) } : {}),
    ...(receipt.error ? { error: receipt.error } : {}),
    ...(batchStatus ? { batch: { batchId: batchStatus.batchId, completed: batchStatus.completedCount, total: batchStatus.totalInBatch, remaining: batchStatus.remainingCount, batchComplete: batchStatus.batchComplete } } : {}),
  };
  const raw = JSON.stringify(payload);
  return raw.length <= 3500 ? raw : JSON.stringify({ ...payload, summary: receipt.summaryExcerpt.slice(0, 600) });
}

/** Tracks spawned sub-agent batches and emits consolidated batch status on completion. */
export class SubAgentBatchTracker {
  private readonly batches = new Map<string, { parentNodeId: string; total: number; receipts: Map<string, SubAgentCompletionReceipt> }>();

  registerSpawn(batchId: string, parentNodeId: string): void {
    const cur = this.batches.get(batchId) ?? { parentNodeId, total: 0, receipts: new Map() };
    cur.total += 1;
    this.batches.set(batchId, cur);
  }

  recordCompletion(receipt: SubAgentCompletionReceipt): SubAgentBatchStatus {
    const cur = this.batches.get(receipt.batchId) ?? { parentNodeId: receipt.parentNodeId, total: 1, receipts: new Map() };
    if (cur.total < cur.receipts.size + 1) cur.total = cur.receipts.size + 1;
    cur.receipts.set(receipt.subagentId, receipt);
    const allReceipts = [...cur.receipts.values()];
    const failedCount = allReceipts.filter((r) => !r.ok).length;
    const completedCount = allReceipts.length;
    const remainingCount = Math.max(0, cur.total - completedCount);
    return {
      batchId: receipt.batchId,
      parentNodeId: cur.parentNodeId,
      totalInBatch: cur.total,
      completedCount,
      failedCount,
      remainingCount,
      batchComplete: remainingCount === 0,
      allReceipts,
    };
  }
}

/** Builds the `2b` individual sub-agent completion acknowledgment & verification prompt. */
export function formatIndividualAckPrompt(receipt: SubAgentCompletionReceipt, batch: SubAgentBatchStatus): string {
  return [
    `[SUBAGENT_COMPLETION_ACK] Sub-agent \`${receipt.subagentId}\` (${receipt.role}) finished with status **${receipt.status}** (${batch.completedCount}/${batch.totalInBatch} in batch \`${batch.batchId}\`).`,
    `- Task: ${receipt.task}`,
    `- Edited files: ${receipt.editedFiles.length ? receipt.editedFiles.join(', ') : '(none)'}`,
    `- Summary: ${receipt.summaryExcerpt || '(no summary)'}`,
    ...(receipt.issuesDetected.length ? [`- Issues detected: ${receipt.issuesDetected.join(' | ')}`] : []),
    'Acknowledge completion, check the work done (inspect edited files or fix any immediate issues if needed), and report status concisely.',
  ].join('\n');
}

/** Builds the `2a` consolidated batch completion prompt once all sub-agents in a batch finish. */
export function formatBatchConsolidationPrompt(batch: SubAgentBatchStatus): string {
  const lines = batch.allReceipts.map((r) =>
    `- \`${r.subagentId}\` (${r.role}): **${r.status}** · files: ${r.editedFiles.join(', ') || 'none'}${r.issuesDetected.length ? ` · issues: ${r.issuesDetected.join('; ')}` : ''}`,
  );
  return [
    `[SUBAGENT_BATCH_COMPLETE] All ${batch.totalInBatch} sub-agent(s) in batch \`${batch.batchId}\` have reported final status (${batch.failedCount} failed).`,
    ...lines,
    'Provide a consolidated summary of what succeeded/failed, verify any remaining integration gaps, and continue with the next step of the plan.',
  ].join('\n');
}

/** Guaranteed non-empty fallback summary when a small local model returns blank post-subagent prose. */
export function formatFallbackAckMarkdown(receipts: SubAgentCompletionReceipt[]): string {
  if (!receipts.length) return 'Sub-agent execution completed.';
  const rows = receipts.map((r) => {
    const files = r.editedFiles.length ? r.editedFiles.map((f) => `\`${f}\``).join(', ') : 'none';
    const warn = r.issuesDetected.length ? ` — **Issues:** ${r.issuesDetected.join('; ')}` : '';
    return `- **${r.subagentId}** (${r.role}): \`${r.status}\` · Files: ${files}${warn}`;
  });
  return `### Sub-Agent Completion Summary\n\n${rows.join('\n')}`;
}
