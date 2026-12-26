/**
 * @fileoverview Unified turn and event persistence abstraction (`TurnStore`) bridging
 * project-scoped `TurnsRepository` and global-scoped `QuickChatStore` (ADR D14).
 */
import type { ProviderId } from '../../../../../packages/shared-types/src/index.ts';
import type { PersistedNodeTurn, PersistedTurnEvent, TurnAttachmentMeta, TurnEventKind, TurnsRepository } from '../../../../../packages/storage/src/repositories/turns.repo.ts';
import type { PersistedTurnView, TurnStreamEvent, TurnStreamEventType } from '../../ipc/harness-contracts.ts';
import type { QuickChatStore } from '../registry/quick-chat-store.ts';

/** Unified turn persistence contract shared by Project DAG nodes and Quick Chat conversations. */
export interface TurnStore {
  createTurn(input: {
    id?: string; role: 'user' | 'assistant' | 'system'; status: string; provider: ProviderId; modelId: string;
    content: string; reasoningText?: string; attachments?: Array<{ kind: string; name: string; path?: string; sizeBytes?: number }>;
    skills?: string[]; mcpTools?: string[]; checkpointId?: string; costUsd?: number; totalTokens?: number;
  }): PersistedTurnView;
  updateTurnOutcome(turnId: string, patch: {
    status?: string; provider?: ProviderId; modelId?: string; content?: string;
    reasoningText?: string | null; inputTokens?: number; outputTokens?: number;
    inputCostUsd?: number; outputCostUsd?: number; costUsd?: number; totalTokens?: number; completedAt?: string | null;
  }): void;
  appendEvent(input: { turnId: string; seq: number; eventType: TurnStreamEventType; toolName?: string; payload: Record<string, unknown> }): TurnStreamEvent;
  getTranscript(): PersistedTurnView[];
}

const NATIVE_KINDS = new Set<TurnEventKind>(['thought_delta', 'tool_start', 'tool_diff', 'tool_result', 'assistant_delta', 'status']);
const VALID_ATTACH = new Set<TurnAttachmentMeta['kind']>(['file', 'folder', 'skill', 'mcp', 'auto']);

const toAttachMeta = (att: { kind: string; name: string; path?: string; sizeBytes?: number }): TurnAttachmentMeta => ({
  kind: VALID_ATTACH.has(att.kind as TurnAttachmentMeta['kind']) ? (att.kind as TurnAttachmentMeta['kind']) : 'file',
  name: att.name, ...(att.path !== undefined ? { path: att.path } : {}), ...(att.sizeBytes !== undefined ? { sizeBytes: att.sizeBytes } : {}),
});

const mapProjectEvent = (e: PersistedTurnEvent): TurnStreamEvent => {
  const eventType = e.eventType === 'status' && typeof e.payload?.streamEventType === 'string'
    ? (e.payload.streamEventType as TurnStreamEventType) : (e.eventType as TurnStreamEventType);
  return {
    runId: e.turnId, turnId: e.turnId, seq: e.seq, eventType,
    ...(e.toolName !== undefined ? { toolName: e.toolName } : {}), payload: e.payload, createdAt: e.createdAt,
  };
};

const mapProjectTurn = (t: PersistedNodeTurn): PersistedTurnView => ({
  id: t.id, turnIndex: t.turnIndex, role: t.role, status: t.status, provider: t.provider as ProviderId, modelId: t.modelId, content: t.content,
  ...(t.reasoningText !== undefined ? { reasoningText: t.reasoningText } : {}),
  attachments: t.attachments.map((a) => ({ ...a })), skills: [...t.skills], mcpTools: [...t.mcpTools],
  ...(t.checkpointId !== undefined ? { checkpointId: t.checkpointId } : {}),
  ...(t.inputTokens !== undefined ? { inputTokens: t.inputTokens } : {}),
  ...(t.outputTokens !== undefined ? { outputTokens: t.outputTokens } : {}),
  ...(t.inputCostUsd !== undefined ? { inputCostUsd: t.inputCostUsd } : {}),
  ...(t.outputCostUsd !== undefined ? { outputCostUsd: t.outputCostUsd } : {}),
  costUsd: t.costUsd, totalTokens: t.totalTokens, createdAt: t.createdAt,
  ...(t.completedAt !== undefined ? { completedAt: t.completedAt } : {}), events: (t.events ?? []).map(mapProjectEvent),
});

/** Creates a project-scoped `TurnStore` backed by workspace `TurnsRepository`. */
export function createProjectTurnStore(turnsRepo: TurnsRepository, meta: { projectId: string; nodeId: string }): TurnStore {
  return {
    createTurn(input) {
      const saved = turnsRepo.createTurn({
        ...(input.id ? { id: input.id } : {}), projectId: meta.projectId, conversationNodeId: meta.nodeId,
        role: input.role, status: input.status, provider: input.provider, modelId: input.modelId, content: input.content,
        ...(input.reasoningText !== undefined ? { reasoningText: input.reasoningText } : {}),
        attachments: (input.attachments ?? []).map(toAttachMeta), skills: input.skills ?? [], mcpTools: input.mcpTools ?? [],
        ...(input.checkpointId !== undefined ? { checkpointId: input.checkpointId } : {}),
        costUsd: input.costUsd ?? 0, totalTokens: input.totalTokens ?? 0,
      });
      return mapProjectTurn(saved);
    },
    updateTurnOutcome(turnId, patch) { turnsRepo.updateTurnOutcome(turnId, patch); },
    appendEvent(input) {
      const isNative = NATIVE_KINDS.has(input.eventType as TurnEventKind);
      const saved = turnsRepo.appendEvent({
        turnId: input.turnId, seq: input.seq, eventType: isNative ? (input.eventType as TurnEventKind) : 'status',
        ...(input.toolName !== undefined ? { toolName: input.toolName } : {}),
        payload: isNative ? input.payload : { ...input.payload, streamEventType: input.eventType },
      });
      return mapProjectEvent(saved);
    },
    getTranscript() { return turnsRepo.listNodeTranscript(meta.nodeId).map(mapProjectTurn); },
  };
}

/** Creates a quick-chat-scoped `TurnStore` backed by `~/.matrix/global.db` `QuickChatStore`. */
export function createQuickChatTurnStore(quickChats: QuickChatStore, conversationId: string): TurnStore {
  return {
    createTurn(input) {
      return quickChats.createTurn({
        ...(input.id ? { id: input.id } : {}), conversationId, role: input.role, status: input.status, provider: input.provider,
        modelId: input.modelId, content: input.content, ...(input.reasoningText !== undefined ? { reasoningText: input.reasoningText } : {}),
        attachments: input.attachments ?? [], skills: input.skills ?? [], mcpTools: input.mcpTools ?? [],
        costUsd: input.costUsd ?? 0, totalTokens: input.totalTokens ?? 0,
      });
    },
    updateTurnOutcome(turnId, patch) { quickChats.updateTurnOutcome(turnId, patch); },
    appendEvent(input) {
      return quickChats.appendEvent({
        turnId: input.turnId, seq: input.seq, eventType: input.eventType,
        ...(input.toolName !== undefined ? { toolName: input.toolName } : {}), payload: input.payload,
      });
    },
    getTranscript() { return quickChats.getTranscript(conversationId).transcript; },
  };
}
