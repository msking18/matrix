/** @fileoverview Status event dispatcher for `harness-stream-renderer.js` (approvals, sub-agents, browser, and agent tasks). */
import { createSubAgentStepRow } from './harness-step-row.js';
import { createApprovalCard } from './harness-approval-card.js';
import { createAskUserCard } from './harness-ask-user-card.js';
import { createTaskMilestoneRow } from './harness-task-milestone.js';

/** Appends a deduped role tag (e.g. `Planner · provider/model`) to the assistant header so users see which model produced which part. */
function addRoleModelTag(modelEl, role, provider, modelId) {
  if (!modelEl || !modelId) return;
  const label = `${role} · ${provider ? `${provider}/` : ''}${modelId}`;
  const exists = Array.from(modelEl.children || []).some((c) => c.dataset?.roleTag === label);
  if (exists) return;
  const tag = document.createElement('span');
  tag.className = 'mx-tag mx-role-model-tag';
  tag.dataset.roleTag = label;
  tag.title = `${role} model`;
  tag.textContent = label;
  modelEl.append(tag);
}

/** Reveals the toolStack container (clears `[hidden]` which uses `display: none !important`). */
const showToolStack = (el) => { el.hidden = false; el.style.display = 'flex'; };

/** Applies a `status` SSE event to the active assistant turn block and forwards UI step events. */
export function applyStreamStatusEvent(p, { opts, trailOpts, toolStack, stepGroups, modelEl, approvalsById, subStepsById }, evtOpts = {}) {
  if (p.state === 'PHASE_UPDATE' && p.title) {
    stepGroups?.setPhase?.(p.title);
    return;
  }
  if (p.state === 'STEP_NARRATION' && p.text) {
    stepGroups?.addNarration?.(p.text);
    return;
  }
  if (p.state === 'TOOL_APPROVAL_REQUIRED') {
    const id = String(p.approvalId || '');
    if (id && !approvalsById.has(id)) {
      showToolStack(toolStack);
      const card = p.conflictKind === 'ask_user'
        ? createAskUserCard({ payload: p, onResolve: trailOpts.onResolveApproval })
        : createApprovalCard({ payload: p, onResolve: trailOpts.onResolveApproval, onPickFolder: trailOpts.onPickFolder });
      approvalsById.set(id, card);
      toolStack.append(card.el);
    }
  } else if (p.state === 'TOOL_APPROVAL_RESOLVED') {
    approvalsById.get(String(p.approvalId || ''))?.resolveState?.({
      approved: Boolean(p.approved), alwaysAllow: Boolean(p.alwaysAllow), workingDir: p.workingDir, action: p.action,
      answer: p.answer, selectedOptions: p.selectedOptions,
    });
    if (p.approved && p.workingDir) trailOpts.onQuickChatDirChanged?.(p.workingDir);
  } else if (p.state === 'MODEL_ALIAS_RESOLVED') {
    const roleTags = Array.from(modelEl.children || []).filter((c) => c.dataset?.roleTag);
    modelEl.textContent = `${opts.provider || '-'} / ${p.requestedModelId || opts.modelId || '-'} → ${p.resolvedModelId || '-'}`;
    for (const t of roleTags) modelEl.append(t);
  } else if (p.state === 'SUBAGENT_PROGRESS' || p.state === 'SUBAGENT_RECEIPT') {
    if (p.modelId) addRoleModelTag(modelEl, `Sub-agent${p.role ? ` (${p.role})` : ''}`, p.provider, p.modelId);
    const key = p.subagentId || p.childNodeId;
    const merged = p.state === 'SUBAGENT_RECEIPT' && p.receipt ? { ...p, ...p.receipt, message: p.receipt.summaryExcerpt || p.message } : p;
    if (key && subStepsById.has(key)) subStepsById.get(key).update(merged);
    else {
      showToolStack(toolStack);
      const row = createSubAgentStepRow({
        payload: merged, onOpenSubAgent: trailOpts.onOpenSubAgent, onCancelSubAgent: trailOpts.onCancelSubAgent,
        onRevertSubAgent: trailOpts.onRevertSubAgent, onOpenFile: trailOpts.onOpenFile,
      });
      if (key) { subStepsById.set(key, row); trailOpts?.allSubStepsById?.set?.(key, row); }
      if (stepGroups) stepGroups.addSubAgent(row.el);
      else toolStack.append(row.el);
    }
    trailOpts.onStepEvent?.({ kind: 'subagent', payload: merged });
  } else if (p.state === 'BROWSER_ACTION' || p.state === 'BROWSER_FRAME') {
    if (!evtOpts?.isReplay) trailOpts.onStepEvent?.({ kind: 'browser', payload: p });
  } else if (p.state === 'TASK_LIST_UPDATED') {
    if (!evtOpts?.isReplay) trailOpts.onStepEvent?.({ kind: 'task_list', tasks: Array.isArray(p.tasks) ? p.tasks : [] });
  } else if (p.state === 'TASK_MILESTONE' && p.task) {
    showToolStack(toolStack);
    toolStack.append(createTaskMilestoneRow(p.task));
  } else if (p.state === 'CONTEXT_USAGE') {
    const promptTokens = Number(p.promptTokens || 0);
    if (promptTokens > 0) trailOpts.onStepEvent?.({ kind: 'context_usage', promptTokens });
  } else if (p.state === 'ORCHESTRATOR_PLANNING' || p.state === 'ORCHESTRATOR_PLAN_READY') {
    addRoleModelTag(modelEl, 'Planner', p.provider, p.modelId);
    showToolStack(toolStack);
    const escFlag = p.isEscalation ? 'true' : 'false';
    const existingPending = Array.from(toolStack.children || []).find(
      (c) => c.classList?.contains?.('harness-plan-row') && c.dataset?.pending === 'true' && c.dataset?.escalation === escFlag,
    );
    const box = existingPending || document.createElement('details');
    if (!existingPending) {
      box.className = 'harness-step-row harness-plan-row';
      box.dataset.escalation = escFlag;
    }
    const labelPrefix = p.isEscalation ? 'Planner Escalation' : (p.state === 'ORCHESTRATOR_PLANNING' ? 'Orchestrator' : 'Orchestrator Plan');
    const summaryText = p.state === 'ORCHESTRATOR_PLANNING'
      ? `${labelPrefix} (${p.provider}/${p.modelId}) ${p.isEscalation ? 'reviewing...' : 'planning...'}`
      : `${labelPrefix} (${p.provider}/${p.modelId})`;
    let sum = box.querySelector?.('summary');
    if (!sum) { sum = document.createElement('summary'); sum.className = 'mono'; box.appendChild(sum); }
    sum.textContent = summaryText;
    if (p.state === 'ORCHESTRATOR_PLANNING') {
      box.dataset.pending = 'true';
    } else {
      delete box.dataset.pending;
      if (p.plan) {
        const pre = document.createElement('div');
        pre.className = 'secondary';
        pre.style.whiteSpace = 'pre-wrap';
        pre.style.marginTop = '6px';
        pre.textContent = String(p.plan);
        box.appendChild(pre);
      }
    }
    // Append (or move finished plan after any Planner tool rows) into toolStack.
    toolStack.append(box);
  } else if (p.state === 'OUTPUT_TRUNCATED_RESUME') {
    showToolStack(toolStack);
    const row = document.createElement('div');
    row.className = 'harness-step-row mx-small';
    row.textContent = p.message || 'Output truncated mid-thought; auto-resuming...';
    toolStack.append(row);
  } else if (p.state === 'MAX_STEPS_REACHED') {
    showToolStack(toolStack);
    const row = document.createElement('div');
    row.className = 'harness-step-row harness-max-steps-row';
    row.style.display = 'flex';
    row.style.alignItems = 'center';
    row.style.justifyContent = 'space-between';
    row.style.gap = '10px';
    const msg = document.createElement('span');
    msg.className = 'mx-small';
    msg.textContent = p.message || `Reached max agent steps (${p.maxSteps || ''}).`;
    row.append(msg);
    if (typeof trailOpts?.onContinue === 'function' && !evtOpts?.isReplay) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mx-btn mx-btn--primary mx-btn--sm';
      btn.textContent = 'Continue';
      btn.addEventListener('click', () => {
        btn.disabled = true;
        btn.textContent = 'Continuing...';
        trailOpts.onContinue();
      });
      row.append(btn);
    }
    toolStack.append(row);
  }
}
