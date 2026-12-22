/**
 * @fileoverview Serialized `2b` -> `2a` parent continuation queue for background sub-agents,
 * with per-node queue draining (`clearNode`) and active-run serialization (`project:${nodeId}`).
 */
import type { ProviderId } from '../../../../../packages/shared-types/src/index.ts';
import type { TurnsRepository } from '../../../../../packages/storage/src/index.ts';
import {
  formatBatchConsolidationPrompt,
  formatIndividualAckPrompt,
  type SubAgentBatchStatus,
  type SubAgentCompletionReceipt,
} from '../subagents/subagent-completion.helper.ts';

export interface ContinuationFollowUp {
  kind: '2b' | '2a';
  prompt: string;
  systemMsg: string;
}

/** Serializes background sub-agent `2b` -> `2a` parent continuation turns per node. */
export class NodeContinuationQueue {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly generations = new Map<string, number>();
  private readonly depthByBatch = new Map<string, number>();

  /** Enqueues a continuation callback for `nodeId`, skipping execution if `clearNode(nodeId)` was called. */
  enqueue(nodeId: string, fn: () => Promise<void>): void {
    const gen = this.generations.get(nodeId) ?? 0;
    const prev = this.queues.get(nodeId) ?? Promise.resolve();
    const runIfCurrent = async () => {
      if ((this.generations.get(nodeId) ?? 0) !== gen) return;
      await fn();
    };
    const next = prev.then(runIfCurrent, runIfCurrent).finally(() => {
      if (this.queues.get(nodeId) === next) this.queues.delete(nodeId);
    });
    this.queues.set(nodeId, next);
  }

  /** Drains/cancels any pending queued continuations for `nodeId`. */
  clearNode(nodeId: string): void {
    this.generations.set(nodeId, (this.generations.get(nodeId) ?? 0) + 1);
    this.queues.delete(nodeId);
  }

  /** Builds `2b` individual ack and `2a` batch consolidation follow-up prompts. */
  buildFollowUps(receipt: SubAgentCompletionReceipt, batchStatus: SubAgentBatchStatus): ContinuationFollowUp[] {
    const count = (this.depthByBatch.get(batchStatus.batchId) ?? 0) + 1;
    this.depthByBatch.set(batchStatus.batchId, count);
    if (count > 24) return [];
    const list: ContinuationFollowUp[] = [{
      kind: '2b',
      prompt: formatIndividualAckPrompt(receipt, batchStatus),
      systemMsg: `Sub-agent \`${receipt.subagentId}\` (${receipt.role}) reported **${receipt.status}** (${batchStatus.completedCount}/${batchStatus.totalInBatch} in batch). Files: ${receipt.editedFiles.join(', ') || 'none'}.${receipt.issuesDetected.length ? ` Issues: ${receipt.issuesDetected.join('; ')}` : ''}`,
    }];
    if (batchStatus.batchComplete && batchStatus.totalInBatch > 1) {
      list.push({
        kind: '2a',
        prompt: formatBatchConsolidationPrompt(batchStatus),
        systemMsg: `All ${batchStatus.totalInBatch} sub-agents in batch \`${batchStatus.batchId}\` completed (${batchStatus.failedCount} failed). Consolidating results.`,
      });
    }
    return list;
  }
}

export interface EnqueueSubAgentContinuationsParams {
  evt: {
    isBackground: boolean;
    parentTarget: { mode: string; workspaceId?: string; projectId?: string; nodeId?: string; provider: ProviderId; modelId: string };
    receipt: SubAgentCompletionReceipt;
    batchStatus: SubAgentBatchStatus;
  };
  queue: NodeContinuationQueue;
  getWs: (workspaceId?: string) => { workspaceId?: string; projectId: string; turnsRepo: TurnsRepository } | null;
  createStore: (
    repo: TurnsRepository,
    meta: { projectId: string; nodeId: string },
  ) => { createTurn(t: { role: 'system'; status: 'COMPLETED'; provider: ProviderId; modelId: string; content: string }): unknown };
  startTurn: (input: {
    mode: 'project';
    workspaceId?: string;
    nodeId: string;
    prompt: string;
    provider: ProviderId;
    modelId: string;
    confidencePct: number;
  }) => Promise<{ runId?: string; turnId: string; userTurnId?: string }>;
  awaitRun: (runId: string) => Promise<void> | undefined;
  getActiveRunId?: (scopeKey: string) => string | undefined;
  awaitActiveRun?: (scopeKey: string) => Promise<void>;
  emitNodeEvent: (nodeId: string, payload: Record<string, unknown>) => void;
}

/** Enqueues `2b` -> `2a` parent continuation turns for a completed background sub-agent. */
export function enqueueSubAgentContinuations(params: EnqueueSubAgentContinuationsParams): void {
  const { evt, queue, getWs, createStore, startTurn, awaitRun, getActiveRunId, awaitActiveRun, emitNodeEvent } = params;
  if (!evt.isBackground || evt.parentTarget.mode !== 'project' || !evt.parentTarget.nodeId) return;
  if (evt.receipt.status === 'ABORTED') return;
  const nodeId = evt.parentTarget.nodeId;
  const wsId = evt.parentTarget.workspaceId;
  const curWs = getWs(wsId);
  if (!curWs || curWs.projectId !== evt.parentTarget.projectId) return;

  for (const item of queue.buildFollowUps(evt.receipt, evt.batchStatus)) {
    queue.enqueue(nodeId, async () => {
      const effectiveWsId = wsId || curWs.workspaceId;
      const scopeKey = effectiveWsId ? `project:${effectiveWsId}:${nodeId}` : `project:${nodeId}`;
      if (awaitActiveRun) {
        await awaitActiveRun(scopeKey);
      } else if (getActiveRunId) {
        let activeRunId = getActiveRunId(scopeKey);
        while (activeRunId) {
          const pending = awaitRun(activeRunId);
          if (!pending) break;
          await pending;
          const nextId = getActiveRunId(scopeKey);
          if (!nextId || nextId === activeRunId) break;
          activeRunId = nextId;
        }
      }

      const ws = getWs(wsId);
      if (!ws || ws.projectId !== evt.parentTarget.projectId) return;
      createStore(ws.turnsRepo, { projectId: ws.projectId, nodeId }).createTurn({
        role: 'system',
        status: 'COMPLETED',
        provider: evt.parentTarget.provider,
        modelId: evt.parentTarget.modelId,
        content: item.systemMsg,
      });
      const started = await startTurn({
        mode: 'project',
        ...(wsId || ws.workspaceId ? { workspaceId: wsId || ws.workspaceId } : {}),
        nodeId,
        prompt: item.prompt,
        provider: evt.parentTarget.provider,
        modelId: evt.parentTarget.modelId,
        ...(evt.parentTarget.apiKeyId !== undefined ? { apiKeyId: evt.parentTarget.apiKeyId } : {}),
        confidencePct: 100,
      });
      if (started.runId) {
        emitNodeEvent(nodeId, {
          type: 'continuation_started',
          kind: item.kind,
          runId: started.runId,
          turnId: started.turnId,
          userTurnId: started.userTurnId,
          subagentId: evt.receipt.subagentId,
          batchId: evt.batchStatus.batchId,
          systemMsg: item.systemMsg,
          ackPrompt: item.prompt,
          provider: evt.parentTarget.provider,
          modelId: evt.parentTarget.modelId,
        });
        await awaitRun(started.runId);
      }
    });
  }
}
