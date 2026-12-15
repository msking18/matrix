/**
 * @fileoverview Deterministic `@xyflow/react` node/edge builders and BFS depth-tiered
 * layout engine for the Matrix Feature & Conversation DAG (`F-11` & `docs/05`).
 */

import type { ConversationEdgeRecord, ConversationEdgeType, ConversationNodeRecord, ProviderId, UsageLedgerRecord } from '../../../../../packages/shared-types/src/index.ts';
import type { FlowEdgeView, FlowNodeView, MatrixFlowNodeType, ReactFlowGraphPayload } from '../../ipc/ipc-contracts.ts';

/** Provider-to-card theme accent mapping rendered on DAG branch nodes. */
export const PROVIDER_THEME_MAP: Record<ProviderId, 'emerald' | 'violet' | 'cyan' | 'indigo' | 'amber'> = {
  gemini: 'emerald', anthropic: 'violet', openai: 'cyan', openrouter: 'indigo',
  ollama: 'amber', 'lm-studio': 'amber', 'llama-cpp': 'amber', vllm: 'amber',
  groq: 'amber', deepseek: 'cyan', xai: 'violet', mistral: 'amber', together: 'indigo', cerebras: 'emerald',
};

/** Input datasets aggregated to construct a React Flow DAG payload for a workspace. */
export interface BuildGraphInput {
  /** Project workspace identifier. */
  projectId: string;
  /** Conversation DAG nodes belonging to the workspace. */
  nodes: ConversationNodeRecord[];
  /** Directed DAG edges linking conversation nodes. */
  edges: ConversationEdgeRecord[];
  /** Optional usage ledger rows used to roll up per-node and feature costs/tokens. */
  usageRows?: UsageLedgerRecord[];
  /** Optional `.ag-memory-mcp` ADR nodes linked via `memoryNodeIds`. */
  memoryAdrNodes?: Array<{ id: string; title: string; slug?: string }>;
  /** Optional `.ag-memory-mcp` dead-end warning cards linked to conversation turns. */
  deadEndNodes?: Array<{ id: string; errorPattern: string; linkedNodeId?: string }>;
  /** Optional VCS commit provenance cards linked to conversation turns. */
  commitNodes?: Array<{ revisionId: string; linkedNodeId: string; summaryLabel: string }>;
}

const NODE_X_SPACING = 340;
const NODE_Y_SPACING = 180;

function resolveFlowNodeType(node: ConversationNodeRecord): MatrixFlowNodeType {
  if (node.nodeType === 'ARENA_FORK') return 'WorktreeArenaNode';
  if (node.nodeType === 'DEAD_END') return 'DeadEndNode';
  return 'ConversationBranchNode';
}

function buildEdgeView(
  id: string,
  source: string,
  target: string,
  edgeKind: ConversationEdgeType,
  targetStatus?: string,
  metadata?: Record<string, unknown>
): FlowEdgeView {
  if (edgeKind === 'HOT_SWAP_HANDOFF') {
    return { id, source, target, edgeKind, animated: true, dashed: true, label: 'Hot-Swap ⚡', metadata };
  }
  if (edgeKind === 'MEMORY_ANCHOR') {
    return { id, source, target, edgeKind, animated: false, dashed: true, metadata };
  }
  return { id, source, target, edgeKind, animated: targetStatus === 'RUNNING', dashed: false, metadata };
}

function assignBfsPositions(
  nodes: FlowNodeView[],
  edges: FlowEdgeView[],
  parentHints: Map<string, string>,
  rootNodeIds: Set<string>,
): void {
  const childrenOf = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  for (const node of nodes) {
    childrenOf.set(node.id, []);
    inDegree.set(node.id, 0);
  }
  const addLink = (src: string, dst: string): void => {
    const list = childrenOf.get(src);
    if (!list || !inDegree.has(dst) || src === dst) return;
    list.push(dst);
    inDegree.set(dst, (inDegree.get(dst) ?? 0) + 1);
  };
  for (const edge of edges) addLink(edge.source, edge.target);
  for (const [childId, parentId] of parentHints) addLink(parentId, childId);

  const depthOf = new Map<string, number>();
  const queue: string[] = [];
  const drainBfs = (): void => {
    for (let head = 0; head < queue.length; head += 1) {
      const current = queue[head]!;
      const nextDepth = (depthOf.get(current) ?? 0) + 1;
      for (const child of childrenOf.get(current) ?? []) {
        if (!depthOf.has(child)) {
          depthOf.set(child, nextDepth);
          queue.push(child);
        }
      }
    }
  };
  for (const node of nodes) {
    if (rootNodeIds.has(node.id)) {
      depthOf.set(node.id, 0);
      queue.push(node.id);
    }
  }
  if (queue.length === 0 && nodes.length > 0) {
    depthOf.set(nodes[0]!.id, 0);
    queue.push(nodes[0]!.id);
  }
  drainBfs();
  for (const node of nodes) {
    if (!depthOf.has(node.id)) {
      depthOf.set(node.id, 0);
      queue.push(node.id);
      drainBfs();
    }
  }

  const tiers = new Map<number, FlowNodeView[]>();
  for (const node of nodes) {
    const depth = depthOf.get(node.id) ?? 0;
    const tier = tiers.get(depth) ?? [];
    tier.push(node);
    tiers.set(depth, tier);
  }
  for (const [depth, tier] of tiers) {
    const offset = (tier.length - 1) / 2;
    for (let i = 0; i < tier.length; i += 1) {
      tier[i]!.position = { x: Math.round((i - offset) * NODE_X_SPACING), y: depth * NODE_Y_SPACING };
    }
  }
}

/** Builds a React Flow graph payload with cost rollups, memory/commit cards, and BFS layout. */
export function buildReactFlowGraph(input: BuildGraphInput): ReactFlowGraphPayload {
  const nodeIds = new Set(input.nodes.map((n) => n.id));
  const usageByNode = new Map<string, { costUsd: number; tokens: number }>();
  for (const row of input.usageRows ?? []) {
    if (!nodeIds.has(row.conversationNodeId)) continue;
    const entry = usageByNode.get(row.conversationNodeId) ?? { costUsd: 0, tokens: 0 };
    entry.costUsd += row.costUsd;
    entry.tokens += row.totalTokens;
    usageByNode.set(row.conversationNodeId, entry);
  }

  const nodeById = new Map(input.nodes.map((n) => [n.id, n]));
  const parentHints = new Map<string, string>();
  const rootNodeIds = new Set<string>();
  const flowNodes: FlowNodeView[] = [];

  for (const node of input.nodes) {
    const metrics = usageByNode.get(node.id);
    const isRoot = !node.parentNodeId || !nodeIds.has(node.parentNodeId);
    if (isRoot) rootNodeIds.add(node.id);
    else if (node.parentNodeId) parentHints.set(node.id, node.parentNodeId);
    flowNodes.push({
      id: node.id, type: resolveFlowNodeType(node), position: { x: 0, y: 0 },
      data: {
        label: node.title, subtitle: node.activeModelId, provider: node.activeProvider,
        themeColor: node.nodeType === 'DEAD_END' ? 'crimson' : PROVIDER_THEME_MAP[node.activeProvider],
        modelId: node.activeModelId, activeApiKeyId: node.activeApiKeyId ?? null, role: node.role, status: node.status,
        costUsd: metrics?.costUsd ?? 0, tokens: metrics?.tokens ?? 0,
        isolatedWorkspacePath: node.isolatedWorkspacePath ?? null, memoryNodeIds: node.memoryNodeIds,
        nodeType: node.nodeType, isRoot,
        source: node.source ?? 'matrix', externalId: node.externalId ?? null, readOnly: Boolean(node.readOnly),
        thinkingLevel: node.activeThinkingLevel ?? 'auto', orchestrateEnabled: Boolean(node.orchestrateEnabled),
        orchestrationOverride: node.orchestrationOverride ?? null,
      },
    });
  }

  const flowEdges: FlowEdgeView[] = input.edges.map((e) =>
    buildEdgeView(e.id, e.sourceNodeId, e.targetNodeId, e.edgeType, nodeById.get(e.targetNodeId)?.status, e.metadata)
  );
  for (const adr of input.memoryAdrNodes ?? []) {
    const adrId = nodeIds.has(adr.id) ? `adr:${adr.id}` : adr.id;
    flowNodes.push({ id: adrId, type: 'MemoryADRNode', position: { x: 0, y: 0 }, data: { label: adr.title, subtitle: adr.slug, themeColor: 'gold', memoryNodeIds: [adr.id] } });
    for (const node of input.nodes) {
      if (node.memoryNodeIds.includes(adr.id)) flowEdges.push(buildEdgeView(`edge-adr-${node.id}-${adrId}`, node.id, adrId, 'MEMORY_ANCHOR'));
    }
  }
  for (const deadEnd of input.deadEndNodes ?? []) {
    const deadEndId = nodeIds.has(deadEnd.id) ? `deadend:${deadEnd.id}` : deadEnd.id;
    flowNodes.push({ id: deadEndId, type: 'DeadEndNode', position: { x: 0, y: 0 }, data: { label: deadEnd.errorPattern, themeColor: 'crimson', status: 'DEAD_END' } });
    if (deadEnd.linkedNodeId) flowEdges.push(buildEdgeView(`edge-deadend-${deadEnd.linkedNodeId}-${deadEndId}`, deadEnd.linkedNodeId, deadEndId, 'MEMORY_ANCHOR'));
  }
  for (const commit of input.commitNodes ?? []) {
    const commitId = `commit:${commit.revisionId}`;
    flowNodes.push({ id: commitId, type: 'CommitProvenanceNode', position: { x: 0, y: 0 }, data: { label: commit.summaryLabel, subtitle: commit.revisionId, themeColor: 'slate' } });
    flowEdges.push(buildEdgeView(`edge-commit-${commit.linkedNodeId}-${commitId}`, commit.linkedNodeId, commitId, 'SEQUENTIAL'));
  }

  assignBfsPositions(flowNodes, flowEdges, parentHints, rootNodeIds);
  return { projectId: input.projectId, nodes: flowNodes, edges: flowEdges };
}
