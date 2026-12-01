/**
 * @fileoverview Feature & Conversation DAG action controller implementing model hot-swap
 * handoffs, Worktree Arena Forking, winner promotion, and semantic zoom/filtering (`F-11`).
 */

import type { AgentRole, ConversationEdgeRecord, ConversationEdgeType, ConversationNodeRecord, ConversationNodeStatus, ProviderId } from '../../../../../packages/shared-types/src/index.ts';
import type { DagFilterOptions, FlowEdgeView, FlowNodeView, ReactFlowGraphPayload } from '../../ipc/ipc-contracts.ts';

/** Optional node metadata fields updated alongside a status transition. */
export interface DagNodeUpdateFields {
  activeProvider?: ProviderId;
  activeModelId?: string;
  activeApiKeyId?: string | null;
  cognitiveHandoffMd?: string | null;
  checkpointTreeHash?: string | null;
}

/** Persistence port abstracting `DagRepository` or IPC storage for DAG mutations. */
export interface DagPersistencePort {
  /** Persists a newly spawned conversation DAG node. */
  createNode(node: ConversationNodeRecord): void | Promise<void>;
  /** Persists a directed edge connecting two DAG nodes. */
  createEdge(edge: ConversationEdgeRecord): void | Promise<void>;
  /** Updates a node's lifecycle status and optional handoff/provider metadata. */
  updateNodeStatus(nodeId: string, status: ConversationNodeStatus, updates?: DagNodeUpdateFields): void | Promise<void>;
  /** Loads all DAG nodes and edges for a workspace project. */
  getWorkspaceGraph(projectId: string):
    | { projectId: string; nodes: ConversationNodeRecord[]; edges: ConversationEdgeRecord[] }
    | Promise<{ projectId: string; nodes: ConversationNodeRecord[]; edges: ConversationEdgeRecord[] }>;
}

function sanitizeModelSlug(modelId: string): string {
  const cleaned = modelId.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned.length > 0 ? cleaned : 'model';
}

function isMacroVisibleNode(node: FlowNodeView): boolean {
  if (node.type === 'WorktreeArenaNode' || node.type === 'CommitProvenanceNode') return true;
  return node.data.nodeType === 'ROOT' || node.data.nodeType === 'MERGE_RESOLUTION' || Boolean(node.data?.isRoot);
}

function buildMacroEdges(edges: FlowEdgeView[], keptIds: Set<string>): FlowEdgeView[] {
  const outgoing = new Map<string, FlowEdgeView[]>();
  for (const edge of edges) {
    const list = outgoing.get(edge.source) ?? [];
    list.push(edge);
    outgoing.set(edge.source, list);
  }
  const result: FlowEdgeView[] = [];
  const seen = new Set<string>();
  const pushEdge = (edge: FlowEdgeView): void => {
    const key = `${edge.source}->${edge.target}:${edge.edgeKind}`;
    if (!seen.has(key) && edge.source !== edge.target) {
      seen.add(key);
      result.push(edge);
    }
  };
  for (const edge of edges) {
    if (keptIds.has(edge.source) && keptIds.has(edge.target)) {
      pushEdge(edge);
    } else if (keptIds.has(edge.source)) {
      const visited = new Set<string>([edge.target]);
      const queue = [edge.target];
      for (let i = 0; i < queue.length; i += 1) {
        for (const nextEdge of outgoing.get(queue[i]!) ?? []) {
          if (keptIds.has(nextEdge.target)) {
            pushEdge({
              id: `macro-${edge.source}-${nextEdge.target}-${edge.edgeKind}`, source: edge.source, target: nextEdge.target,
              edgeKind: edge.edgeKind, animated: edge.animated, dashed: edge.dashed, label: edge.label,
              metadata: { ...(edge.metadata ?? {}), macroBridged: true },
            });
          } else if (!visited.has(nextEdge.target)) {
            visited.add(nextEdge.target);
            queue.push(nextEdge.target);
          }
        }
      }
    }
  }
  return result;
}

function matchesFilter(node: FlowNodeView, searchLower: string, modelLower: string): boolean {
  if (!searchLower && !modelLower) return false;
  if (modelLower && !(node.data.modelId ?? '').toLowerCase().includes(modelLower)) return false;
  if (!searchLower) return true;
  const fields = [node.id, node.data.label, node.data.subtitle, node.data.modelId, node.data.role, node.data.provider];
  return fields.some((val) => typeof val === 'string' && val.toLowerCase().includes(searchLower));
}

function makeEdge(
  projectId: string, sourceNodeId: string, targetNodeId: string,
  edgeType: ConversationEdgeType, metadata: Record<string, unknown>, createdAt: string
): ConversationEdgeRecord {
  return { id: `edge_${globalThis.crypto.randomUUID()}`, projectId, sourceNodeId, targetNodeId, edgeType, metadata, createdAt };
}

/** Orchestrates interactive DAG mutations, arena comparisons, and semantic zoom filtering. */
export class DagActionsController {
  readonly #persistence: DagPersistencePort;

  /** @param persistence Repository or IPC port persisting DAG nodes and edges. */
  constructor(persistence: DagPersistencePort) {
    this.#persistence = persistence;
  }

  /** Hot-swaps an active node to a new provider/model with a compiled Cognitive Handoff Packet. */
  async hotSwapNodeModel(params: {
    projectId: string; sourceNodeId: string; nextProvider: ProviderId;
    nextModelId: string; nextApiKeyId?: string | null; reason: string; handoffMarkdown: string; title?: string;
  }): Promise<{ newNodeId: string; newNode: ConversationNodeRecord; edge: ConversationEdgeRecord; sourceStatus: ConversationNodeStatus }> {
    const snapshot = await this.#persistence.getWorkspaceGraph(params.projectId);
    const sourceNode = snapshot.nodes.find((n) => n.id === params.sourceNodeId);
    if (!sourceNode) {
      throw new Error(`Cannot hot-swap missing source node "${params.sourceNodeId}" in project "${params.projectId}"`);
    }
    const now = new Date().toISOString();
    const newNode: ConversationNodeRecord = {
      id: `node_${globalThis.crypto.randomUUID()}`, projectId: params.projectId,
      parentNodeId: params.sourceNodeId, nodeType: 'AGENT_BRANCH',
      title: params.title ?? (sourceNode ? `${sourceNode.title} (${params.nextModelId})` : `Hot-Swap: ${params.nextModelId}`),
      role: sourceNode?.role ?? 'coder', activeProvider: params.nextProvider, activeModelId: params.nextModelId,
      activeApiKeyId: params.nextApiKeyId ?? null, isolatedWorkspacePath: sourceNode?.isolatedWorkspacePath ?? null,
      vcsBranchOrChangeId: sourceNode?.vcsBranchOrChangeId ?? null, cognitiveHandoffMd: params.handoffMarkdown,
      memoryNodeIds: sourceNode ? [...sourceNode.memoryNodeIds] : [], status: 'IDLE', createdAt: now,
    };
    const sourceStatus: ConversationNodeStatus = /quota|429/i.test(params.reason) ? 'PAUSED_QUOTA' : 'COMPLETED';
    const edge = makeEdge(
      params.projectId, params.sourceNodeId, newNode.id, 'HOT_SWAP_HANDOFF',
      { reason: params.reason, nextModelId: params.nextModelId, handoffMarkdown: params.handoffMarkdown }, now
    );
    await this.#persistence.updateNodeStatus(params.sourceNodeId, sourceStatus);
    await this.#persistence.createNode(newNode);
    await this.#persistence.createEdge(edge);
    return { newNodeId: newNode.id, newNode, edge, sourceStatus };
  }

  /** Spawns isolated Worktree Arena Fork sibling nodes for parallel multi-model comparison. */
  async forkWorktreeArena(params: {
    projectId: string; parentNodeId: string;
    contenders: Array<{ provider: ProviderId; modelId: string; apiKeyId?: string | null; role?: 'planner' | 'coder' | 'reviewer' }>;
  }): Promise<{ forkedNodeIds: string[]; forkedNodes: ConversationNodeRecord[]; edges: ConversationEdgeRecord[] }> {
    const now = new Date().toISOString();
    const forkedNodes: ConversationNodeRecord[] = [];
    const edges: ConversationEdgeRecord[] = [];
    for (let index = 0; index < params.contenders.length; index += 1) {
      const contender = params.contenders[index]!;
      const role: AgentRole = contender.role ?? 'coder';
      const node: ConversationNodeRecord = {
        id: `node_${globalThis.crypto.randomUUID()}`, projectId: params.projectId,
        parentNodeId: params.parentNodeId, nodeType: 'ARENA_FORK', title: `Arena #${index + 1}: ${contender.modelId}`,
        role, activeProvider: contender.provider, activeModelId: contender.modelId, activeApiKeyId: contender.apiKeyId ?? null,
        isolatedWorkspacePath: `.matrix/worktrees/arena-${params.parentNodeId}-${index}-${sanitizeModelSlug(contender.modelId)}`,
        memoryNodeIds: [], status: 'IDLE', createdAt: now,
      };
      const edge = makeEdge(params.projectId, params.parentNodeId, node.id, 'ARENA_FORK', { arenaIndex: index, modelId: contender.modelId }, now);
      await this.#persistence.createNode(node);
      await this.#persistence.createEdge(edge);
      forkedNodes.push(node);
      edges.push(edge);
    }
    return { forkedNodeIds: forkedNodes.map((n) => n.id), forkedNodes, edges };
  }

  /** Marks the winning arena node as `COMPLETED` and archives losing contenders as `DEAD_END`. */
  async promoteArenaWinner(params: { winnerNodeId: string; loserNodeIds: string[] }): Promise<{ winnerNodeId: string; deadEndNodeIds: string[] }> {
    const deadEndNodeIds = [...new Set(params.loserNodeIds)].filter((id) => id !== params.winnerNodeId);
    await this.#persistence.updateNodeStatus(params.winnerNodeId, 'COMPLETED');
    for (const loserId of deadEndNodeIds) {
      await this.#persistence.updateNodeStatus(loserId, 'DEAD_END');
    }
    return { winnerNodeId: params.winnerNodeId, deadEndNodeIds };
  }

  /** Applies semantic zoom (`MACRO`/`MICRO`) and case-insensitive search/model highlighting. */
  filterGraphForViewport(graph: ReactFlowGraphPayload, filter: DagFilterOptions): ReactFlowGraphPayload {
    const searchLower = (filter.searchQuery ?? '').trim().toLowerCase();
    const modelLower = (filter.modelIdFilter ?? '').trim().toLowerCase();
    const baseNodes = filter.zoomMode === 'MACRO' ? graph.nodes.filter(isMacroVisibleNode) : graph.nodes;
    const keptIds = new Set(baseNodes.map((n) => n.id));
    const edges = filter.zoomMode === 'MACRO'
      ? buildMacroEdges(graph.edges, keptIds)
      : graph.edges.filter((e) => keptIds.has(e.source) && keptIds.has(e.target));
    const nodes = baseNodes.map((node) => ({
      ...node,
      data: { ...node.data, isHighlighted: matchesFilter(node, searchLower, modelLower) },
    }));
    return { projectId: graph.projectId, nodes, edges };
  }
}
