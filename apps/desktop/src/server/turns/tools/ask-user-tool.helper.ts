/**
 * @fileoverview Mid-turn `ask_user` clarification tool helper that pauses on `ToolApprovalBroker`
 * and emits inline choice/input cards in the Node Harness stream.
 */
import type { AskUserOption, AskUserPayload, ToolApprovalBroker } from '../guards/tool-approval-broker.ts';

export interface AskUserToolInput {
  question: string;
  context?: string;
  options?: Array<string | AskUserOption>;
  allowFreeText?: boolean;
  multiSelect?: boolean;
  placeholder?: string;
}

export interface AskUserToolResult {
  ok: boolean;
  skipped: boolean;
  selectedOptions: string[];
  answer: string;
  reason?: string;
}

function normalizeOptions(raw: unknown): AskUserOption[] {
  if (!Array.isArray(raw)) return [];
  const out: AskUserOption[] = [];
  for (const item of raw) {
    if (out.length >= 8) break;
    if (typeof item === 'string' && item.trim()) {
      out.push({ label: item.trim().slice(0, 140) });
    } else if (item && typeof item === 'object') {
      const obj = item as { label?: unknown; description?: unknown };
      const label = typeof obj.label === 'string' ? obj.label.trim().slice(0, 140) : '';
      if (!label) continue;
      const desc = typeof obj.description === 'string' && obj.description.trim() ? obj.description.trim().slice(0, 220) : undefined;
      out.push({ label, ...(desc ? { description: desc } : {}) });
    }
  }
  return out;
}

/** Normalizes raw `ask_user` tool call arguments into a validated {@link AskUserPayload}. */
export function normalizeAskUserInput(args: Record<string, unknown>): AskUserPayload {
  const question = typeof args.question === 'string' ? args.question.trim() : '';
  if (!question) throw new Error('ask_user requires a non-empty "question" string.');
  const context = typeof args.context === 'string' && args.context.trim() ? args.context.trim().slice(0, 600) : undefined;
  const options = normalizeOptions(args.options);
  const allowFreeText = typeof args.allowFreeText === 'boolean' ? args.allowFreeText : true;
  const multiSelect = Boolean(args.multiSelect);
  const placeholder = typeof args.placeholder === 'string' && args.placeholder.trim() ? args.placeholder.trim().slice(0, 120) : undefined;
  return {
    question: question.slice(0, 600),
    ...(context ? { context } : {}),
    ...(options.length > 0 ? { options } : {}),
    allowFreeText,
    multiSelect,
    ...(placeholder ? { placeholder } : {}),
  };
}

/** Creates the `ToolExecContext.askUser` hook bound to the active turn's `ToolApprovalBroker`. */
export function createAskUserHook(params: {
  approvalBroker: ToolApprovalBroker;
  runId: string;
  nodeId: string;
  workspaceId?: string;
  mode: 'project' | 'quick_chat';
  conversationId?: string;
  emitStatus: (payload: Record<string, unknown>) => void;
  signal: AbortSignal;
}): (input: AskUserToolInput) => Promise<AskUserToolResult> {
  const { approvalBroker, runId, nodeId, workspaceId, mode, conversationId, emitStatus, signal } = params;
  return async (input: AskUserToolInput): Promise<AskUserToolResult> => {
    const askPayload = normalizeAskUserInput(input as unknown as Record<string, unknown>);
    const { approval, decision } = approvalBroker.requestApproval({
      ...(workspaceId ? { workspaceId } : {}),
      runId,
      nodeId,
      mode,
      ...(conversationId ? { conversationId } : {}),
      capability: 'codeExec',
      toolName: 'ask_user',
      targetPreview: askPayload.question.slice(0, 220),
      conflictKind: 'ask_user',
      askPayload,
      interactive: true,
      signal,
    });
    emitStatus({ state: 'TOOL_APPROVAL_REQUIRED', ...approval });
    const res = await decision;
    const selectedOptions = Array.isArray(res.selectedOptions)
      ? res.selectedOptions.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : [];
    const answer = typeof res.answer === 'string' ? res.answer.trim() : '';
    const skipped = res.action === 'skip' || (!res.approved && !answer && selectedOptions.length === 0);
    emitStatus({
      state: 'TOOL_APPROVAL_RESOLVED',
      approvalId: approval.approvalId,
      approved: res.approved,
      action: res.action ?? (skipped ? 'skip' : 'answer'),
      ...(answer ? { answer } : {}),
      ...(selectedOptions.length ? { selectedOptions } : {}),
      ...(res.reason ? { reason: res.reason } : {}),
    });
    return {
      ok: true,
      skipped,
      selectedOptions,
      answer,
      ...(res.reason ? { reason: res.reason } : {}),
    };
  };
}

/** Executes the `ask_user` tool call using `ctx.askUser`. */
export async function runAskUserTool(
  askUser: ((input: AskUserToolInput) => Promise<AskUserToolResult>) | undefined,
  args: Record<string, unknown>,
): Promise<string> {
  if (!askUser) throw new Error('ask_user is unavailable in this execution context.');
  const payload = normalizeAskUserInput(args);
  const res = await askUser(payload);
  return JSON.stringify(res);
}
