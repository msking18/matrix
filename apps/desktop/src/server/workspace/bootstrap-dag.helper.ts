/**
 * @fileoverview Builds the `DesktopIpcDependencies['dagController']` handlers for
 * graph projection, model hot-swap handoffs, and Worktree Arena forks with task cloning.
 */
import { join } from 'node:path';
import {
  AgMemorySqliteReader,
  compileCognitiveHandoff,
  formatHandoffMarkdown,
  resolveAgMemoryStorePath,
} from '../../../../../packages/memory-bridge/src/index.ts';
import { buildReactFlowGraph } from '../../features/dag/dag-node-builders.ts';
import type { DesktopIpcDependencies } from '../../main/ipc-router.ts';
import type { AgentTurnRunner } from '../turns/agent-turn-runner.ts';
import type { ChatWorktreeService } from './chat-worktree-service.ts';
import { promoteArenaWinnerWithMerge, provisionAndRunArena } from './fork-arena.helper.ts';
import type { WorkspaceRuntime } from './workspace-runtime.ts';

/** Builds the DAG controller bound to the active/pooled runtime resolver. */
export function createBootstrapDagController(
  resolveRuntime: (workspaceId?: string) => WorkspaceRuntime,
  agMemoryDataDir?: string,
  extra?: { worktreeService?: ChatWorktreeService; turnRunner?: AgentTurnRunner },
): DesktopIpcDependencies['dagController'] {
  return {
    getGraph: async (filter, workspaceId) => {
      const rt = resolveRuntime(workspaceId);
      if (!rt.hasWorkspace) return { projectId: '', nodes: [], edges: [] };
      const snap = rt.dagRepo.getWorkspaceGraph(rt.projectId);
      const memAdrs = rt.scanner.readMemoryAndDeadEnds().architectureNodes.slice(0, 8)
        .map((m) => ({ id: m.id, title: m.title, slug: m.slug ?? m.id }));
      const hiddenSubIds = new Set(snap.nodes.filter((n) => n.id.startsWith('sub-') && n.status !== 'RUNNING').map((n) => n.id));
      const visNodes = hiddenSubIds.size ? snap.nodes.filter((n) => !hiddenSubIds.has(n.id)) : snap.nodes;
      const visEdges = hiddenSubIds.size ? snap.edges.filter((e) => !hiddenSubIds.has(e.sourceNodeId) && !hiddenSubIds.has(e.targetNodeId)) : snap.edges;
      const graph = buildReactFlowGraph({
        projectId: rt.projectId,
        nodes: visNodes,
        edges: visEdges,
        usageRows: rt.usageRepo.listUsageByProject(rt.projectId),
        memoryAdrNodes: memAdrs,
      });
      return rt.projectGraph.enrichFlowGraph(filter ? rt.dagActions.filterGraphForViewport(graph, filter) : graph);
    },

    hotSwapNodeModel: async (req) => {
      const rt = resolveRuntime(req.workspaceId);
      const snap = rt.dagRepo.getWorkspaceGraph(rt.projectId);
      const src = snap.nodes.find((n) => n.id === req.sourceNodeId);
      const dirtyFiles = rt.provRepo.listProjectSpans(rt.projectId).filter((s) => s.status === 'DIRTY').map((s) => s.filePath);
      const reader = new AgMemorySqliteReader(resolveAgMemoryStorePath(rt.workspaceDir, agMemoryDataDir) ?? join(rt.workspaceDir, '.ag-memory-mcp', 'memory.db'));
      const mem = (() => {
        try {
          return { architectureNodes: reader.getHydratedStatus(rt.workspaceDir).architectureNodes, ...reader.getFileMemories(dirtyFiles) };
        } finally {
          reader.close();
        }
      })();
      const handoffMarkdown = formatHandoffMarkdown(compileCognitiveHandoff({
        activeGoal: src?.title ?? rt.workspaceDir,
        previousModelId: src?.activeModelId ?? 'unknown',
        nextModelId: req.nextModelId,
        handoffReason: req.reason,
        dirtyFiles,
        architectureNodes: mem.architectureNodes,
        fileMemories: mem.nodes,
        deadEnds: mem.deadEnds,
        nextMicroTask: req.nextMicroTask,
      }));
      const res = await rt.dagActions.hotSwapNodeModel({
        projectId: rt.projectId,
        sourceNodeId: req.sourceNodeId,
        nextProvider: req.nextProvider,
        nextModelId: req.nextModelId,
        nextApiKeyId: req.nextApiKeyId,
        reason: req.reason,
        handoffMarkdown,
      });
      rt.tasksRepo.cloneIncompleteTasksForBranch({
        projectId: rt.projectId,
        sourceNodeId: req.sourceNodeId,
        targetNodeId: res.newNodeId,
      });
      return { newNodeId: res.newNodeId, handoffMarkdown };
    },

    forkArena: async (req) => {
      const rt = resolveRuntime(req.workspaceId);
      const res = await rt.dagActions.forkWorktreeArena({
        projectId: rt.projectId,
        parentNodeId: req.parentNodeId,
        contenders: req.contenders,
      });
      for (const targetNodeId of res.forkedNodeIds) {
        rt.tasksRepo.cloneIncompleteTasksForBranch({
          projectId: rt.projectId,
          sourceNodeId: req.parentNodeId,
          targetNodeId,
        });
      }
      return provisionAndRunArena({
        rt,
        parentNodeId: req.parentNodeId,
        forkedNodeIds: res.forkedNodeIds,
        contenders: req.contenders,
        prompt: req.prompt,
        workspaceId: req.workspaceId,
        worktreeService: extra?.worktreeService,
        turnRunner: extra?.turnRunner,
      });
    },

    promoteArenaWinner: async (req) => {
      const rt = resolveRuntime(req.workspaceId);
      return promoteArenaWinnerWithMerge({
        rt,
        winnerNodeId: req.winnerNodeId,
        loserNodeIds: req.loserNodeIds,
        worktreeService: extra?.worktreeService,
      });
    },
  };
}
