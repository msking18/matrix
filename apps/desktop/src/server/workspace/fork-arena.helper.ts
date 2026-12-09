/**
 * @fileoverview Real Git worktree provisioning, parallel contender dispatch, and
 * winner merge-back + loser cleanup for Fork Arena (`dag:forkArena` & `dag:promoteArenaWinner`).
 */
import { existsSync } from 'node:fs';
import type { ChatWorktreeService } from './chat-worktree-service.ts';
import type { WorkspaceRuntime } from './workspace-runtime.ts';
import type { AgentTurnRunner } from '../turns/agent-turn-runner.ts';

export async function provisionAndRunArena(params: {
  rt: WorkspaceRuntime;
  parentNodeId: string;
  forkedNodeIds: string[];
  contenders: Array<{ provider: string; modelId: string }>;
  prompt?: string;
  workspaceId?: string;
  worktreeService?: ChatWorktreeService;
  turnRunner?: AgentTurnRunner;
}): Promise<{ forkedNodeIds: string[]; runIds: string[] }> {
  const { rt, parentNodeId, forkedNodeIds, contenders, prompt, workspaceId, worktreeService, turnRunner } = params;
  const parentOverlay = rt.projectGraph.getNodeOverlay(parentNodeId);
  const parentTurns = rt.turnsRepo.listNodeTranscript(parentNodeId);
  const lastAssistant = [...parentTurns].reverse().find((t) => t.role === 'assistant' && t.content.trim());
  const handoffMd = lastAssistant
    ? `<MATRIX_COGNITIVE_HANDOFF>\nParent Goal Context:\n${lastAssistant.content.trim().slice(0, 1200)}\n</MATRIX_COGNITIVE_HANDOFF>`
    : null;
  const dirtyFiles = rt.provRepo.listProjectSpans(rt.projectId).filter((s) => s.status === 'DIRTY').map((s) => s.filePath);

  for (let i = 0; i < forkedNodeIds.length; i += 1) {
    const nodeId = forkedNodeIds[i]!;
    let wtPath: string | null = null;
    let branch: string | null = null;
    if (worktreeService && rt.workspaceDir) {
      try {
        const info = await worktreeService.createForNode({ workspaceDir: rt.workspaceDir, nodeId, migrateDirtyFiles: dirtyFiles });
        wtPath = info.worktreePath;
        branch = info.branch;
      } catch {
        wtPath = null;
        branch = null;
      }
    }
    rt.db.raw
      .prepare('UPDATE conversation_nodes SET isolated_workspace_path = ?, vcs_branch_or_change_id = ?, cognitive_handoff_md = COALESCE(?, cognitive_handoff_md) WHERE id = ?')
      .run(wtPath, branch, handoffMd, nodeId);
    if (parentOverlay.phase || parentOverlay.groupId) {
      rt.projectGraph.updateConversationNode(rt.db, { nodeId, phase: parentOverlay.phase, groupId: parentOverlay.groupId });
    }
  }

  const runIds: string[] = [];
  const trimmedPrompt = prompt?.trim();
  if (trimmedPrompt && turnRunner) {
    const dispatches = forkedNodeIds.map((nodeId, idx) => {
      const c = contenders[idx];
      return turnRunner.startTurn({
        mode: 'project',
        workspaceId,
        nodeId,
        prompt: trimmedPrompt,
        provider: c?.provider as never,
        modelId: c?.modelId,
      }).catch(() => null);
    });
    const results = await Promise.all(dispatches);
    for (const r of results) {
      if (r?.runId) runIds.push(r.runId);
    }
  }

  return { forkedNodeIds, runIds };
}

export async function promoteArenaWinnerWithMerge(params: {
  rt: WorkspaceRuntime;
  winnerNodeId: string;
  loserNodeIds?: string[];
  worktreeService?: ChatWorktreeService;
}): Promise<{ winnerNodeId: string; deadEndNodeIds: string[]; merged: boolean; conflictFiles: string[]; summary: string }> {
  const { rt, winnerNodeId, worktreeService } = params;
  const snap = rt.dagRepo.getWorkspaceGraph(rt.projectId);
  const winnerNode = snap.nodes.find((n) => n.id === winnerNodeId);
  if (!winnerNode) throw new Error(`Arena winner node "${winnerNodeId}" not found.`);

  let loserNodeIds = params.loserNodeIds?.length
    ? params.loserNodeIds
    : snap.nodes
      .filter((n) => n.id !== winnerNodeId && n.nodeType === 'ARENA_FORK' && n.parentNodeId === winnerNode.parentNodeId)
      .map((n) => n.id);

  const promoted = await rt.dagActions.promoteArenaWinner({ winnerNodeId, loserNodeIds });
  let merged = false;
  let conflictFiles: string[] = [];
  let summary = `Promoted ${winnerNodeId} and marked ${promoted.deadEndNodeIds.length} contender(s) as DEAD_END.`;

  if (worktreeService && rt.workspaceDir && winnerNode.isolatedWorkspacePath && winnerNode.vcsBranchOrChangeId && existsSync(winnerNode.isolatedWorkspacePath)) {
    const mergeRes = await worktreeService.mergeIntoRoot({
      nodeId: winnerNodeId,
      rootWorkspaceDir: rt.workspaceDir,
      worktreePath: winnerNode.isolatedWorkspacePath,
      branch: winnerNode.vcsBranchOrChangeId,
      migratedDirtyFiles: [],
    });
    merged = mergeRes.merged;
    conflictFiles = mergeRes.conflictFiles;
    summary = mergeRes.summary;
    if (merged) {
      await worktreeService.removeWorktree({ workspaceDir: rt.workspaceDir, worktreePath: winnerNode.isolatedWorkspacePath, branch: winnerNode.vcsBranchOrChangeId, backgroundTaskManager: rt.backgroundTaskManager }).catch(() => undefined);
      rt.db.raw.prepare('UPDATE conversation_nodes SET isolated_workspace_path = NULL, vcs_branch_or_change_id = NULL WHERE id = ?').run(winnerNodeId);
    }
  }

  for (const loserId of promoted.deadEndNodeIds) {
    const loserNode = snap.nodes.find((n) => n.id === loserId);
    if (worktreeService && rt.workspaceDir && loserNode?.isolatedWorkspacePath && existsSync(loserNode.isolatedWorkspacePath)) {
      await worktreeService.removeWorktree({ workspaceDir: rt.workspaceDir, worktreePath: loserNode.isolatedWorkspacePath, branch: loserNode.vcsBranchOrChangeId ?? undefined, backgroundTaskManager: rt.backgroundTaskManager }).catch(() => undefined);
      rt.db.raw.prepare('UPDATE conversation_nodes SET isolated_workspace_path = NULL, vcs_branch_or_change_id = NULL WHERE id = ?').run(loserId);
    }
  }

  return { winnerNodeId: promoted.winnerNodeId, deadEndNodeIds: promoted.deadEndNodeIds, merged, conflictFiles, summary };
}
