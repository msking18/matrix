/**
 * @fileoverview Per-scope FIFO turn queue, active-run steer prompt buffer,
 * backward-compatible scope-key resolution, and busy-scope dispatch helpers.
 */
import { randomUUID } from 'node:crypto';
import type { ChatMessage } from '../../../../../packages/shared-types/src/index.ts';
import type { StartTurnInput, StartTurnResult, TurnStreamEventType } from '../../ipc/harness-contracts.ts';

/** Supported per-node concurrency behaviors when a turn is already active on a scope. */
export type TurnConcurrencyMode = 'reject' | 'queue' | 'steer';

/** Manages per-scope FIFO queued turns and per-run active steer prompt injection. */
export class RunQueueManager {
  private readonly queues = new Map<string, StartTurnInput[]>();
  private readonly steers = new Map<string, string[]>();

  /** Appends a follow-up turn input to `scopeKey` FIFO queue and returns 1-based position. */
  enqueue(scopeKey: string, input: StartTurnInput): { position: number; queueLength: number } {
    const list = this.queues.get(scopeKey) ?? [];
    list.push(input);
    this.queues.set(scopeKey, list);
    return { position: list.length, queueLength: list.length };
  }

  /** Pops and returns the next queued turn input for `scopeKey`, if any. */
  shiftNext(scopeKey: string): StartTurnInput | undefined {
    const list = this.queues.get(scopeKey);
    if (!list || list.length === 0) return undefined;
    const next = list.shift();
    if (list.length === 0) this.queues.delete(scopeKey);
    return next;
  }

  /** Buffers a steer prompt for an active `runId` and returns the buffered count. */
  pushSteer(runId: string, prompt: string): number {
    const clean = prompt.trim();
    const list = this.steers.get(runId) ?? [];
    if (!clean) return list.length;
    list.push(clean);
    this.steers.set(runId, list);
    return list.length;
  }

  /** Drains and returns all buffered steer prompts for `runId` in FIFO order. */
  drainSteers(runId: string): string[] {
    const list = this.steers.get(runId);
    if (!list || list.length === 0) return [];
    this.steers.delete(runId);
    return list;
  }

  /** Clears any queued follow-up turns waiting on `scopeKey`. */
  clearScope(scopeKey: string): void {
    this.queues.delete(scopeKey);
  }
}

/** Resolves an exact or legacy (`project:${nodeId}`) scope key against `activeRunByScope`. */
export function resolveActiveScopeKey(activeRunByScope: ReadonlyMap<string, string>, scopeKey: string): string | undefined {
  if (activeRunByScope.has(scopeKey)) return scopeKey;
  if (scopeKey.startsWith('project:') && scopeKey.indexOf(':', 8) === -1) {
    const suffix = `:${scopeKey.slice(8)}`;
    for (const candidate of activeRunByScope.keys()) {
      if (candidate.startsWith('project:') && candidate.endsWith(suffix)) return candidate;
    }
  }
  return undefined;
}

/** Handles `startTurn` when `scopeKey` already has an active run (`steer`, `queue`, or `reject`). */
export function handleBusyScopeStart(params: {
  activeRunId: string;
  scopeKey: string;
  input: StartTurnInput;
  prompt: string;
  runQueue: RunQueueManager;
}): StartTurnResult {
  const mode: TurnConcurrencyMode = params.input.concurrencyMode ?? 'queue';
  if (mode === 'reject') {
    throw new Error(`Turn scope "${params.scopeKey}" is busy with active run ${params.activeRunId}.`);
  }
  if (mode === 'steer') {
    params.runQueue.pushSteer(params.activeRunId, params.prompt);
    return { status: 'STEERED', runId: params.activeRunId, turnId: params.activeRunId };
  }
  const { position } = params.runQueue.enqueue(params.scopeKey, params.input);
  return { status: 'QUEUED', turnId: randomUUID(), queuePosition: position };
}

/** Drains queued steer prompts for `runId`, appends them as user messages, and emits status events. */
export function drainSteersIntoMessages(
  runQueue: RunQueueManager,
  runId: string,
  messages: ChatMessage[],
  emit: (eventType: TurnStreamEventType, payload: Record<string, unknown>) => void,
): number {
  const steers = runQueue.drainSteers(runId);
  for (const content of steers) {
    messages.push({ role: 'user', content });
    emit('status', { state: 'TURN_STEERED', message: content });
  }
  return steers.length;
}

/** Injects any mid-step steer prompts when a model step produces zero tool calls, returning true to continue loop. */
export function maybeInjectMidTurnSteers(params: {
  runQueue: RunQueueManager;
  runId: string;
  step: number;
  maxSteps: number;
  stepText: string;
  messages: ChatMessage[];
  emit: (eventType: TurnStreamEventType, payload: Record<string, unknown>) => void;
}): boolean {
  if (params.step + 1 >= params.maxSteps) return false;
  const steers = params.runQueue.drainSteers(params.runId);
  if (steers.length === 0) return false;
  if (params.stepText) params.messages.push({ role: 'assistant', content: params.stepText });
  for (const content of steers) {
    params.messages.push({ role: 'user', content });
    params.emit('status', { state: 'TURN_STEERED', message: content });
  }
  return true;
}
