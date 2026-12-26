/**
 * @fileoverview Per-scope FIFO turn queue, active-run steer prompt buffer,
 * backward-compatible scope-key resolution, and busy-scope dispatch helpers.
 */
import { randomUUID } from 'node:crypto';
import type { ChatMessage } from '../../../../../../packages/shared-types/src/index.ts';
import type { StartTurnInput, StartTurnResult, TurnStreamEventType } from '../../../ipc/harness-contracts.ts';

/** Supported per-node concurrency behaviors when a turn is already active on a scope. */
export type TurnConcurrencyMode = 'reject' | 'queue' | 'steer';

/** Manages per-scope FIFO queued turns and per-run active steer prompt injection. */
export class RunQueueManager {
  private readonly queues = new Map<string, Array<{ id: string; input: StartTurnInput }>>();
  private readonly steers = new Map<string, Array<{ id: string; prompt: string }>>();

  /** Appends a follow-up turn input to `scopeKey` FIFO queue and returns 1-based position & item id. */
  enqueue(scopeKey: string, input: StartTurnInput): { id: string; position: number; queueLength: number } {
    const id = randomUUID();
    const list = this.queues.get(scopeKey) ?? [];
    list.push({ id, input });
    this.queues.set(scopeKey, list);
    return { id, position: list.length, queueLength: list.length };
  }

  /** Prepends a turn input to the front of `scopeKey` FIFO queue (used for unconsumed steers). */
  unshift(scopeKey: string, input: StartTurnInput): { id: string; queueLength: number } {
    const id = randomUUID();
    const list = this.queues.get(scopeKey) ?? [];
    list.unshift({ id, input });
    this.queues.set(scopeKey, list);
    return { id, queueLength: list.length };
  }

  /** Pops and returns the next queued turn input for `scopeKey`, if any. */
  shiftNext(scopeKey: string): StartTurnInput | undefined {
    const list = this.queues.get(scopeKey);
    if (!list || list.length === 0) return undefined;
    const next = list.shift();
    if (list.length === 0) this.queues.delete(scopeKey);
    return next?.input;
  }

  /** Updates a still-queued item's prompt in place; returns false if already popped/started. */
  updateQueued(scopeKey: string, itemId: string, prompt: string): boolean {
    const clean = prompt.trim();
    if (!clean) return false;
    const list = this.queues.get(scopeKey);
    const hit = list?.find((item) => item.id === itemId);
    if (!hit) return false;
    hit.input = { ...hit.input, prompt: clean };
    return true;
  }

  /** Removes a still-queued item before it starts; returns false if already popped/started. */
  removeQueued(scopeKey: string, itemId: string): boolean {
    const list = this.queues.get(scopeKey);
    if (!list) return false;
    const idx = list.findIndex((item) => item.id === itemId);
    if (idx < 0) return false;
    list.splice(idx, 1);
    if (list.length === 0) this.queues.delete(scopeKey);
    return true;
  }

  /** Buffers a steer prompt for an active `runId` and returns the buffered count. */
  pushSteer(runId: string, prompt: string): number {
    return this.pushSteerWithId(runId, prompt).count;
  }

  /** Buffers a steer prompt for an active `runId` and returns `{ id, count }`. */
  pushSteerWithId(runId: string, prompt: string): { id: string; count: number } {
    const clean = prompt.trim();
    const list = this.steers.get(runId) ?? [];
    if (!clean) return { id: '', count: list.length };
    const id = randomUUID();
    list.push({ id, prompt: clean });
    this.steers.set(runId, list);
    return { id, count: list.length };
  }

  /** Updates an unconsumed steer prompt for `runId`; returns false if already consumed. */
  updateSteer(runId: string, itemId: string, prompt: string): boolean {
    const clean = prompt.trim();
    if (!clean) return false;
    const list = this.steers.get(runId);
    const hit = list?.find((item) => item.id === itemId);
    if (!hit) return false;
    hit.prompt = clean;
    return true;
  }

  /** Removes an unconsumed steer prompt for `runId`; returns false if already consumed. */
  removeSteer(runId: string, itemId: string): boolean {
    const list = this.steers.get(runId);
    if (!list) return false;
    const idx = list.findIndex((item) => item.id === itemId);
    if (idx < 0) return false;
    list.splice(idx, 1);
    if (list.length === 0) this.steers.delete(runId);
    return true;
  }

  /** Drains and returns all buffered steer prompts for `runId` in FIFO order. */
  drainSteers(runId: string): string[] {
    const list = this.steers.get(runId);
    if (!list || list.length === 0) return [];
    this.steers.delete(runId);
    return list.map((item) => item.prompt);
  }

  /** Clears any queued follow-up turns waiting on `scopeKey`. */
  clearScope(scopeKey: string): void {
    this.queues.delete(scopeKey);
  }
}

/** Resolves an exact, legacy (`project:${nodeId}`), or quick_chat<->impromptu scope key against `activeRunByScope`. */
export function resolveActiveScopeKey(activeRunByScope: ReadonlyMap<string, string>, scopeKey: string): string | undefined {
  if (activeRunByScope.has(scopeKey)) return scopeKey;
  // DEV_COMPAT(MX-141): remove impromptu:<id> <-> quick_chat:<id> mapping before v1.0.0 release
  if (scopeKey.startsWith('quick_chat:')) {
    const legacy = `impromptu:${scopeKey.slice(11)}`;
    if (activeRunByScope.has(legacy)) return legacy;
  } else if (scopeKey.startsWith('impromptu:')) {
    const modern = `quick_chat:${scopeKey.slice(10)}`;
    if (activeRunByScope.has(modern)) return modern;
  }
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
    const { id } = params.runQueue.pushSteerWithId(params.activeRunId, params.prompt);
    return { status: 'STEERED', runId: params.activeRunId, turnId: params.activeRunId, queueItemId: id };
  }
  const { id, position } = params.runQueue.enqueue(params.scopeKey, params.input);
  return { status: 'QUEUED', turnId: randomUUID(), queuePosition: position, queueItemId: id };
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
