/**
 * @fileoverview Cooldown-gated, prefix-cache-safe `<system_reminder>` engine for live agent steps.
 */
import type { ChatMessage, NormalizedToolCall } from '../../../../../../packages/shared-types/src/index.ts';
import type { TurnStreamEventType } from '../../../ipc/harness-contracts.ts';
import { formatTaskTurnContext, type TurnTaskSummaryItem } from './turn-tasks-sync.helper.ts';

const PROSE_EXT_RE = /\.(?:md|markdown|txt|rst|adoc)$/i;
const MUTATION_TOOLS = new Set(['edit_file', 'write_file', 'multi_edit']);
const VERIFY_TOOLS = new Set(['run_shell', 'start_background_command']);
const TASK_TOOLS = new Set(['set_tasks', 'update_task']);
const SERIAL_READ_TOOLS = new Set(['read_file', 'list_files', 'search_files', 'search_memory', 'get_file_memories']);
export const BOOKKEEPING_TOOLS = new Set(['set_tasks', 'update_task', 'list_tasks', 'load_skill', 'list_capabilities']);

/** Returns true when a step invokes only planning/meta bookkeeping tools (exempt from main step budget). */
export function isBookkeepingOnlyStep(calls: readonly NormalizedToolCall[]): boolean {
  return calls.length > 0 && calls.every((c) => BOOKKEEPING_TOOLS.has(c.name));
}

/** Wraps one or more concise reminder lines in `<system_reminder>...</system_reminder>`. */
export function formatSystemReminder(lines: readonly string[]): string {
  const clean = lines.map((l) => l.trim()).filter(Boolean);
  if (clean.length === 0) return '';
  return `<system_reminder>\n${clean.join('\n')}\n</system_reminder>`;
}

/** Appends a reminder block onto the latest `role: 'tool'` message in `messages` (never `messages[0]`). */
export function appendReminderToLastToolMessage(messages: ChatMessage[], reminder: string): boolean {
  if (!reminder) return false;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
    if (m.role === 'tool') {
      messages[i] = { ...m, content: `${m.content}\n\n${reminder}` };
      return true;
    }
  }
  return false;
}

function isFailedToolContent(content: string): boolean {
  const trimmed = content.trimStart();
  return /^Error(?:\s*\[|:)/i.test(trimmed) || /"ok"\s*:\s*false/.test(trimmed);
}

function stableArgsKey(args: Record<string, unknown> | undefined): string {
  if (!args || typeof args !== 'object') return '';
  const keys = Object.keys(args).sort();
  const out: Record<string, unknown> = {};
  for (const k of keys) out[k] = args[k];
  return JSON.stringify(out).slice(0, 200);
}

function extractMutatedPath(call: NormalizedToolCall): string {
  const args = call.arguments;
  if (!args) return '';
  const raw = args.filePath ?? args.path ?? '';
  return typeof raw === 'string' ? raw.trim() : '';
}

function isCodeOrConfigFile(filePath: string): boolean {
  if (!filePath) return true;
  return !PROSE_EXT_RE.test(filePath);
}

/** Evaluates per-run anti-loop, post-edit verification, step-budget, and task-drift reminders. */
export class StepReminderTracker {
  private readonly failedSignatures = new Map<string, number>();
  private lastAntiLoopStep = -99;
  private budgetWarned = false;
  private stepsSinceTaskTool = 0;
  private lastTaskDriftStep = -99;
  private verificationNudgeFired = false;
  private hasUnverifiedCodeEdit = false;
  private anyMutationAttempted = false;
  private explorationNudgeFired = false;
  private consecutiveSerialReadSteps = 0;
  private serialBatchNudgeFired = false;

  /** Evaluates reminders after a tool step and appends any fired `<system_reminder>` to the last tool message. */
  applyAfterToolStep(params: {
    step: number;
    maxSteps: number;
    calls: readonly NormalizedToolCall[];
    stepToolMsgs: readonly ChatMessage[];
    messages: ChatMessage[];
    consecutiveErrorSteps: number;
    plannerEscalated: boolean;
    activeTasks?: readonly TurnTaskSummaryItem[];
    emit?: (type: TurnStreamEventType, payload: Record<string, unknown>) => void;
  }): string[] {
    const notes: string[] = [];
    const kinds: string[] = [];
    const callById = new Map(params.calls.map((c) => [c.id, c]));

    let repeatedFailedCall = false;
    let sawVerifySuccess = false;
    let sawCodeEditSuccess = false;

    for (const msg of params.stepToolMsgs) {
      const failed = isFailedToolContent(msg.content);
      const call = msg.toolCallId ? callById.get(msg.toolCallId) : undefined;
      if (failed && call) {
        const sig = `${call.name}:${stableArgsKey(call.arguments)}`;
        const count = (this.failedSignatures.get(sig) ?? 0) + 1;
        this.failedSignatures.set(sig, count);
        if (count >= 2) repeatedFailedCall = true;
      } else if (!failed && call) {
        if (VERIFY_TOOLS.has(call.name)) sawVerifySuccess = true;
        if (MUTATION_TOOLS.has(call.name) && isCodeOrConfigFile(extractMutatedPath(call))) {
          sawCodeEditSuccess = true;
        }
      }
    }

    if (sawVerifySuccess) this.hasUnverifiedCodeEdit = false;
    if (sawCodeEditSuccess) this.hasUnverifiedCodeEdit = true;
    if (params.calls.some((c) => MUTATION_TOOLS.has(c.name))) this.anyMutationAttempted = true;

    if (params.calls.length === 1 && SERIAL_READ_TOOLS.has(params.calls[0]!.name)) {
      this.consecutiveSerialReadSteps += 1;
    } else {
      this.consecutiveSerialReadSteps = 0;
    }
    if (!this.serialBatchNudgeFired && this.consecutiveSerialReadSteps >= 4) {
      notes.push('You have made 4 consecutive single-tool read/search calls. Batch independent read_file, search_files, or list_files calls in a single response (they run in parallel) to save steps and latency.');
      kinds.push('serial_batch_nudge');
      this.serialBatchNudgeFired = true;
    }

    if (!this.anyMutationAttempted && !this.explorationNudgeFired && params.step >= 7) {
      notes.push('You have spent 8 steps exploring without modifying any files. If this task requires code changes, stop exploring and start implementing now.');
      kinds.push('exploration_nudge');
      this.explorationNudgeFired = true;
    }

    if (
      !params.plannerEscalated
      && params.step - this.lastAntiLoopStep >= 2
      && (params.consecutiveErrorSteps >= 2 || repeatedFailedCall)
    ) {
      notes.push('Repeated tool failure detected. Stop retrying the same call—inspect the error, re-read target files, or check check_dead_ends before trying a different approach.');
      kinds.push('anti_loop');
      this.lastAntiLoopStep = params.step;
    }

    if (this.hasUnverifiedCodeEdit && !this.verificationNudgeFired) {
      notes.push('Workspace code was modified. Before concluding, verify your changes with relevant tests/checks (e.g. run_shell) or explicitly state what could not be verified.');
      kinds.push('post_edit_verify');
      this.verificationNudgeFired = true;
    }

    if (!this.budgetWarned && params.maxSteps >= 6 && params.step === params.maxSteps - 3) {
      notes.push('3 tool steps remaining in this turn. Finish current edits and verify rather than starting new work.');
      kinds.push('step_budget');
      this.budgetWarned = true;
    }

    if (params.calls.some((c) => TASK_TOOLS.has(c.name))) {
      this.stepsSinceTaskTool = 0;
    } else {
      this.stepsSinceTaskTool += 1;
    }

    if (this.stepsSinceTaskTool >= 6 && params.step - this.lastTaskDriftStep >= 6 && params.activeTasks?.length) {
      const taskSummary = formatTaskTurnContext(params.activeTasks, 600);
      if (taskSummary) {
        notes.push(`Task check-in (6 steps since last task update):\n${taskSummary}`);
        kinds.push('task_drift');
        this.lastTaskDriftStep = params.step;
      }
    }

    if (notes.length > 0) {
      const formatted = formatSystemReminder(notes);
      appendReminderToLastToolMessage(params.messages, formatted);
      params.emit?.('status', { state: 'HARNESS_REMINDER', kinds, message: notes.join(' ') });
    }
    return kinds;
  }
}
