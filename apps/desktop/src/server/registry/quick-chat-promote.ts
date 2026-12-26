/**
 * @fileoverview Promotes a global quick chat conversation and its full transcript/events
 * into a new or existing local Matrix workspace Feature epic & root node (ADR D14).
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { ensureProjectMemoryInitialized } from '../../../../../packages/memory-bridge/src/index.ts';
import type { ProviderId } from '../../../../../packages/shared-types/src/index.ts';
import type {
  PersistedNodeTurn, PersistedTurnEvent, TurnAttachmentMeta, TurnEventKind, TurnsRepository,
} from '../../../../../packages/storage/src/repositories/turns.repo.ts';
import type { WorkspaceTasksRepository } from '../../../../../packages/storage/src/repositories/workspace-tasks.repo.ts';
import type { PromoteProjectInput, PromoteProjectResult, TurnStreamEvent } from '../../ipc/harness-contracts.ts';
import type { QuickChatStore } from './quick-chat-store.ts';
import type { QuickChatTaskStatus } from './quick-chat-tasks-store.ts';

/** Dependency injection contract for {@link promoteQuickChatToProject}. */
export interface PromoteDeps {
  store: QuickChatStore;
  agMemoryDataDir?: string;
  prepareDir?: (input: PromoteProjectInput) => string;
  rebindWorkspace: (dir: string) => Promise<{
    workspace: Record<string, unknown>;
    projectId: string;
    createRootNode: (title: string, prov: ProviderId, modelId: string) => { nodeId: string };
    turnsRepo: TurnsRepository;
    tasksRepo?: WorkspaceTasksRepository;
  }>;
}

const TERMINAL_QUICK_CHAT_TASK_STATUSES = new Set<QuickChatTaskStatus>(['completed', 'skipped', 'failed']);

const NATIVE_EVENT_KINDS = new Set<TurnEventKind>([
  'thought_delta', 'tool_start', 'tool_diff', 'tool_result', 'assistant_delta', 'status',
]);
const VALID_ATTACH_KINDS = new Set<TurnAttachmentMeta['kind']>(['file', 'skill', 'mcp', 'auto']);

function normalizeAttachment(att: { kind: string; name: string; path?: string; sizeBytes?: number }): TurnAttachmentMeta {
  const kind: TurnAttachmentMeta['kind'] = VALID_ATTACH_KINDS.has(att.kind as TurnAttachmentMeta['kind'])
    ? (att.kind as TurnAttachmentMeta['kind'])
    : 'file';
  return {
    kind,
    name: att.name,
    ...(att.path !== undefined ? { path: att.path } : {}),
    ...(att.sizeBytes !== undefined ? { sizeBytes: att.sizeBytes } : {}),
  };
}

function mapStreamEvent(evt: TurnStreamEvent, turnId: string): PersistedTurnEvent {
  const isNative = NATIVE_EVENT_KINDS.has(evt.eventType as TurnEventKind);
  return {
    id: randomUUID(),
    turnId,
    seq: evt.seq,
    eventType: isNative ? (evt.eventType as TurnEventKind) : 'status',
    ...(evt.toolName !== undefined ? { toolName: evt.toolName } : {}),
    payload: isNative ? evt.payload : { ...evt.payload, streamEventType: evt.eventType },
    createdAt: evt.createdAt,
  };
}

/** Validates and prepares the target project folder for `NEW` or `LOCAL` promotion. */
export function preparePromoteTargetDir(input: PromoteProjectInput): string {
  const rawPath = typeof input?.path === 'string' ? input.path.trim() : '';
  if (!rawPath || rawPath.includes('\0')) throw new Error('Target project path must be a non-empty valid path');

  if (input.mode === 'NEW') {
    const rawName = typeof input.name === 'string' ? input.name.trim() : '';
    if (rawName.includes('\0') || rawName.includes('/') || rawName.includes('\\') || rawName.includes('..')) {
      throw new Error('New project folder name is invalid');
    }
    const targetDir = rawName ? resolve(rawPath, rawName) : resolve(rawPath);
    mkdirSync(targetDir, { recursive: true });
    if (input.initGit !== false && !existsSync(join(targetDir, '.git'))) {
      try { execFileSync('git', ['init'], { cwd: targetDir, timeout: 3000, stdio: 'ignore', windowsHide: true }); } catch { /* ignore */ }
    }
    return targetDir;
  }

  if (input.mode === 'LOCAL') {
    const targetDir = resolve(rawPath);
    if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
      throw new Error(`Target workspace directory does not exist: ${targetDir}`);
    }
    return targetDir;
  }

  throw new Error(`Unsupported promotion mode: ${String(input.mode)}`);
}

/**
 * Promotes a quick chat conversation into a workspace Feature epic + root node,
 * migrates all turns and events into workspace SQLite, and marks/archives the quick chat.
 */
export async function promoteQuickChatToProject(
  deps: PromoteDeps,
  input: PromoteProjectInput,
): Promise<PromoteProjectResult> {
  const { conversation, transcript } = deps.store.getTranscript(input.conversationId);
  const targetDir = (deps.prepareDir ?? preparePromoteTargetDir)(input);
  if (!(deps as { skipMemoryInit?: boolean }).skipMemoryInit) {
    try {
      ensureProjectMemoryInitialized(targetDir, { projectName: input.title?.trim() || basename(targetDir), dataRoot: deps.agMemoryDataDir });
    } catch (err) {
      console.warn(`[quick-chat-promote] Non-fatal project memory initialization warning for "${targetDir}":`, err instanceof Error ? err.message : String(err));
    }
  }
  const bound = await deps.rebindWorkspace(targetDir);
  const rootTitle = input.title?.trim() || conversation.title;
  const { nodeId } = bound.createRootNode(rootTitle, conversation.provider, conversation.modelId);

  const migratedTurns: PersistedNodeTurn[] = transcript.map((turn) => ({
    id: turn.id,
    projectId: bound.projectId,
    conversationNodeId: nodeId,
    turnIndex: turn.turnIndex,
    role: turn.role,
    status: turn.status,
    provider: turn.provider,
    modelId: turn.modelId,
    content: turn.content,
    ...(turn.reasoningText !== undefined ? { reasoningText: turn.reasoningText } : {}),
    attachments: turn.attachments.map(normalizeAttachment),
    skills: [...turn.skills],
    mcpTools: [...turn.mcpTools],
    ...(turn.checkpointId !== undefined ? { checkpointId: turn.checkpointId } : {}),
    costUsd: turn.costUsd,
    totalTokens: turn.totalTokens,
    createdAt: turn.createdAt,
    ...(turn.completedAt !== undefined ? { completedAt: turn.completedAt } : {}),
    events: (turn.events ?? []).map((evt) => mapStreamEvent(evt, turn.id)),
  }));

  bound.turnsRepo.insertBatch(migratedTurns);
  const incompleteTasks = deps.store.tasks.list(conversation.id).filter((t) => !TERMINAL_QUICK_CHAT_TASK_STATUSES.has(t.status));
  if (bound.tasksRepo && incompleteTasks.length > 0) {
    incompleteTasks.forEach((t, idx) => {
      bound.tasksRepo!.createTask({
        projectId: bound.projectId,
        nodeId,
        title: t.title,
        description: t.description,
        status: t.status === 'in_progress' ? 'pending' : t.status,
        ownerKind: 'node',
        ownerId: nodeId,
        sortOrder: idx,
        resultSummary: t.resultSummary,
        sourceKind: 'quick_chat_promote',
        sourceId: t.id,
      });
    });
  }
  deps.store.markPromoted(conversation.id, targetDir, nodeId);

  return {
    workspace: bound.workspace,
    nodeId,
    migratedTurns: migratedTurns.length,
  };
}
