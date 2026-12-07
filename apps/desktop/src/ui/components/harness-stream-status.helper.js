/** @fileoverview Status event dispatcher for `harness-stream-renderer.js` (approvals, sub-agents, browser, and agent tasks). */
import { createSubAgentStepRow } from './harness-step-row.js';
import { createApprovalCard } from './harness-approval-card.js';
import { createTaskMilestoneRow } from './harness-task-milestone.js';

/** Applies a `status` SSE event to the active assistant turn block and forwards UI step events. */
export function applyStreamStatusEvent(p, { opts, trailOpts, toolStack, modelEl, approvalsById, subStepsById }, evtOpts = {}) {
  if (p.state === 'TOOL_APPROVAL_REQUIRED') {
    const id = String(p.approvalId || '');
    if (id && !approvalsById.has(id)) {
      toolStack.style.display = 'flex';
      const card = createApprovalCard({ payload: p, onResolve: trailOpts.onResolveApproval, onPickFolder: trailOpts.onPickFolder });
      approvalsById.set(id, card);
      toolStack.append(card.el);
    }
  } else if (p.state === 'TOOL_APPROVAL_RESOLVED') {
    approvalsById.get(String(p.approvalId || ''))?.resolveState?.({
      approved: Boolean(p.approved), alwaysAllow: Boolean(p.alwaysAllow), workingDir: p.workingDir, action: p.action,
    });
    if (p.approved && p.workingDir) trailOpts.onImpromptuDirChanged?.(p.workingDir);
  } else if (p.state === 'MODEL_ALIAS_RESOLVED') {
    modelEl.textContent = `${opts.provider || '-'} / ${p.requestedModelId || opts.modelId || '-'} → ${p.resolvedModelId || '-'}`;
  } else if (p.state === 'SUBAGENT_PROGRESS' || p.state === 'SUBAGENT_RECEIPT') {
    const key = p.subagentId || p.childNodeId;
    const merged = p.state === 'SUBAGENT_RECEIPT' && p.receipt ? { ...p, ...p.receipt, message: p.receipt.summaryExcerpt || p.message } : p;
    if (key && subStepsById.has(key)) subStepsById.get(key).update(merged);
    else {
      toolStack.style.display = 'flex';
      const row = createSubAgentStepRow({
        payload: merged, onOpenSubAgent: trailOpts.onOpenSubAgent, onCancelSubAgent: trailOpts.onCancelSubAgent,
        onRevertSubAgent: trailOpts.onRevertSubAgent, onOpenFile: trailOpts.onOpenFile,
      });
      if (key) subStepsById.set(key, row);
      toolStack.append(row.el);
    }
    trailOpts.onStepEvent?.({ kind: 'subagent', payload: merged });
  } else if (p.state === 'BROWSER_ACTION' || p.state === 'BROWSER_FRAME') {
    if (!evtOpts?.isReplay) trailOpts.onStepEvent?.({ kind: 'browser', payload: p });
  } else if (p.state === 'TASK_LIST_UPDATED') {
    if (!evtOpts?.isReplay) trailOpts.onStepEvent?.({ kind: 'task_list', tasks: Array.isArray(p.tasks) ? p.tasks : [] });
  } else if (p.state === 'TASK_MILESTONE' && p.task) {
    toolStack.style.display = 'flex';
    toolStack.append(createTaskMilestoneRow(p.task));
  } else if (p.state === 'ORCHESTRATOR_PLANNING' || p.state === 'ORCHESTRATOR_PLAN_READY') {
    toolStack.style.display = 'flex';
    const box = document.createElement('details');
    box.className = 'harness-step-row';
    const sum = document.createElement('summary');
    sum.className = 'mono';
    sum.textContent = p.state === 'ORCHESTRATOR_PLANNING' ? `⚡ Orchestrator (${p.provider}/${p.modelId}) planning...` : `⚡ Orchestrator Plan (${p.provider}/${p.modelId})`;
    box.appendChild(sum);
    if (p.plan) { const pre = document.createElement('div'); pre.className = 'secondary'; pre.style.whiteSpace = 'pre-wrap'; pre.style.marginTop = '6px'; pre.textContent = String(p.plan); box.appendChild(pre); }
    toolStack.append(box);
  }
}
