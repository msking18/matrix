/**
 * @fileoverview Conversation turn revert & checkpoint rollback service supporting both
 * project DAG nodes (per-file snapshots + WorkspaceCheckpointer + provenance reversion)
 * and global quick chat conversations.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { deleteCheckpointDir, sweepUnreferencedObjects, WorkspaceCheckpointer } from '../../../../../packages/sandbox/src/index.ts';
import { type DagRepository, type MatrixDatabase, deleteTurnsFromIndex, getNodeTurnById, listTurnsFromIndex, markProvenanceRevertedByTurnIds } from '../../../../../packages/storage/src/index.ts';
import { isQuickChatMode } from '../../ipc/harness-contracts.ts';
import type { PersistedTurnView } from '../../ipc/harness-contracts.ts';
import { type FileSnapshotEntry, rollbackFileSnapshots } from './tools/tool-snapshot.helper.ts';
import type { WorkspaceFolderConfig } from '../workspace/workspace-settings-store.ts';
import type { QuickChatStore } from '../registry/quick-chat-store.ts';

/** Dependencies required by {@link revertConversationToTurn}. */
export interface RevertServiceDeps {
  db?: MatrixDatabase; workspaceDir?: string; dagRepo?: DagRepository;
  quickChatStore: QuickChatStore; turnRunner: { abortAndAwaitScope(scopeKey: string): Promise<boolean> };
}

/** Input payload identifying the target turn and conversation scope to revert to. */
export interface RevertTurnInput {
  mode: 'project' | 'quick_chat'; nodeId?: string; conversationId?: string; targetTurnId: string;
}

/** Rehydrated draft payload returned after reverting to a turn. */
export interface RevertTurnDraft {
  prompt: string; attachments: PersistedTurnView['attachments']; skills: string[]; mcpTools: string[];
}

/** Outcome returned by {@link revertConversationToTurn}. */
export interface RevertTurnResult {
  ok: true; abortedActiveRun: boolean; revertedTurnCount: number; restoredFiles: string[]; draft: RevertTurnDraft;
}

const SAFE_CKPT_RE = /^[A-Za-z0-9._-]+$/;
const isSafeCkptId = (id: string): boolean => Boolean(id && id !== '.' && id !== '..' && SAFE_CKPT_RE.test(id));
function safeParseArray<T>(raw: string | undefined): T[] {
  if (!raw) return [];
  try { const parsed = JSON.parse(raw); return Array.isArray(parsed) ? (parsed as T[]) : []; } catch { return []; }
}

/** Attaches a child sub-agent checkpoint ID to a parent turn's checkpoint directory for cascading revert. */
export function registerSubCheckpoint(workspaceDir: string, parentCkptId: string, subCkptId: string): void {
  if (!isSafeCkptId(parentCkptId) || !isSafeCkptId(subCkptId) || parentCkptId === subCkptId) return;
  const ckptDir = join(resolve(workspaceDir), '.matrix', 'checkpoints', parentCkptId);
  const subPath = join(ckptDir, 'sub-checkpoints.json');
  const existing = existsSync(subPath) ? safeParseArray<string>(readFileSync(subPath, 'utf8')).filter(isSafeCkptId) : [];
  if (!existing.includes(subCkptId)) existing.push(subCkptId);
  mkdirSync(ckptDir, { recursive: true });
  writeFileSync(subPath, JSON.stringify(existing, null, 2), 'utf8');
}

/**
 * Rolls back a checkpoint's artifacts in strict causal order:
 * 1) child sub-agent checkpoints in reverse order,
 * 2) pre-shell `manifest.json` (and legacy `shell-ckpt.json`),
 * 3) pre-edit `files.json` (which holds pre-shell V0 files and external `@ext/` snapshots).
 */
export function rollbackCheckpointArtifacts(
  workspaceDir: string,
  ckptId: string,
  restoredFiles: string[] = [],
  folders?: WorkspaceFolderConfig,
  visited = new Set<string>(),
): string[] {
  if (!isSafeCkptId(ckptId) || visited.has(ckptId)) return restoredFiles;
  visited.add(ckptId);
  const ckptDir = join(resolve(workspaceDir), '.matrix', 'checkpoints', ckptId);

  const subCkptsPath = join(ckptDir, 'sub-checkpoints.json');
  if (existsSync(subCkptsPath)) {
    const subIds = safeParseArray<string>(readFileSync(subCkptsPath, 'utf8'));
    for (let i = subIds.length - 1; i >= 0; i--) {
      if (typeof subIds[i] === 'string') rollbackCheckpointArtifacts(workspaceDir, subIds[i]!, restoredFiles, folders, visited);
    }
  }

  const manifestPath = join(ckptDir, 'manifest.json');
  if (existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { files?: Array<{ path?: string }> };
      for (const f of manifest.files ?? []) if (f?.path) restoredFiles.push(f.path);
    } catch { /* ignore parse error; checkpointer validates */ }
    new WorkspaceCheckpointer().rollbackToCheckpoint(workspaceDir, ckptId);
  }

  const shellCkptPath = join(ckptDir, 'shell-ckpt.json');
  if (existsSync(shellCkptPath)) {
    try {
      const meta = JSON.parse(readFileSync(shellCkptPath, 'utf8')) as { checkpointId?: string };
      if (meta.checkpointId && isSafeCkptId(meta.checkpointId)) {
        const subManifest = join(resolve(workspaceDir), '.matrix', 'checkpoints', meta.checkpointId, 'manifest.json');
        if (existsSync(subManifest)) {
          const m = JSON.parse(readFileSync(subManifest, 'utf8')) as { files?: Array<{ path?: string }> };
          for (const f of m.files ?? []) if (f?.path) restoredFiles.push(f.path);
          new WorkspaceCheckpointer().rollbackToCheckpoint(workspaceDir, meta.checkpointId);
        }
      }
    } catch { /* ignore corrupt shell-ckpt metadata */ }
  }

  const filesJsonPath = join(ckptDir, 'files.json');
  if (existsSync(filesJsonPath)) {
    try {
      const entries = JSON.parse(readFileSync(filesJsonPath, 'utf8')) as FileSnapshotEntry[];
      if (Array.isArray(entries)) for (const e of entries) if (e?.filePath) restoredFiles.push(e.filePath);
    } catch { /* rollbackFileSnapshots will validate */ }
    rollbackFileSnapshots(workspaceDir, ckptId, folders);
  }
  return restoredFiles;
}

/**
 * Aborts any in-flight run for the target scope, rolls back workspace file snapshots
 * and checkpoints in descending turn order, marks provenance spans as reverted,
 * truncates turns at/after `targetTurnId`, and returns the target turn as a re-editable draft.
 */
export async function revertConversationToTurn(
  deps: RevertServiceDeps,
  input: RevertTurnInput,
): Promise<RevertTurnResult> {
  const targetTurnId = input.targetTurnId?.trim();
  if (!targetTurnId) throw new Error('targetTurnId is required.');

  if (isQuickChatMode(input.mode)) {
    const convId = input.conversationId?.trim();
    if (!convId) throw new Error('conversationId is required for quick chat revert.');
    const abortedActiveRun = await deps.turnRunner.abortAndAwaitScope(`quick_chat:${convId}`);
    const target = deps.quickChatStore.getTurnById(convId, targetTurnId);
    if (!target) throw new Error(`Turn "${targetTurnId}" not found in quick chat conversation "${convId}".`);
    const revertedTurnCount = deps.quickChatStore.deleteTurnsFromIndex(convId, target.turnIndex);
    return {
      ok: true,
      abortedActiveRun,
      revertedTurnCount,
      restoredFiles: [],
      draft: {
        prompt: target.content,
        attachments: target.attachments,
        skills: target.skills,
        mcpTools: target.mcpTools,
      },
    };
  }

  const nodeId = input.nodeId?.trim();
  if (!nodeId) throw new Error('nodeId is required for project revert.');
  if (!deps.db || !deps.workspaceDir || !deps.dagRepo) {
    throw new Error('Project revert requires active workspace db, workspaceDir, and dagRepo.');
  }
  const targetNode = deps.dagRepo.getNode?.(nodeId);
  if (targetNode?.readOnly) {
    throw new Error('Cannot revert turns on a read-only imported conversation node.');
  }

  const abortedActiveRun = await deps.turnRunner.abortAndAwaitScope(`project:${nodeId}`);
  const target = getNodeTurnById(deps.db, nodeId, targetTurnId);
  if (!target) throw new Error(`Turn "${targetTurnId}" not found on node "${nodeId}".`);

  const turnsDesc = listTurnsFromIndex(deps.db, nodeId, target.turnIndex);
  const restoredFiles: string[] = [];
  for (const turn of turnsDesc) {
    if (turn.checkpointId) {
      rollbackCheckpointArtifacts(deps.workspaceDir, turn.checkpointId, restoredFiles);
    }
  }

  markProvenanceRevertedByTurnIds(deps.db, nodeId, turnsDesc.map((t) => t.id));
  const revertedTurnCount = deleteTurnsFromIndex(deps.db, nodeId, target.turnIndex);
  deps.dagRepo.updateNodeStatus(nodeId, 'IDLE');

  try {
    for (const turn of turnsDesc) {
      if (turn.checkpointId) {
        deleteCheckpointDir(deps.workspaceDir, turn.checkpointId, { sweep: false });
      }
    }
    sweepUnreferencedObjects(deps.workspaceDir);
  } catch { /* best-effort checkpoint cleanup after revert */ }

  return {
    ok: true,
    abortedActiveRun,
    revertedTurnCount,
    restoredFiles: [...new Set(restoredFiles)],
    draft: {
      prompt: target.content,
      attachments: safeParseArray<PersistedTurnView['attachments'][number]>(target.attachmentsJson),
      skills: safeParseArray<string>(target.skillsJson),
      mcpTools: safeParseArray<string>(target.mcpToolsJson),
    },
  };
}
