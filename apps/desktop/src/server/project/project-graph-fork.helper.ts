/**
 * @fileoverview Writable conversation branch forking and `<MATRIX_COGNITIVE_HANDOFF>`
 * synthesis helper for `ProjectGraphService` (capped <= 8,000 chars for prefix-cache safety).
 */
import type { ConversationEdgeRecord, ConversationNodeRecord, ProviderId } from '../../../../../packages/shared-types/src/index.ts';
import type { DagRepository, TurnsRepository } from '../../../../../packages/storage/src/index.ts';
import { compileParentDigestBody, mergeHandoffPackets } from './cognitive-handoff.helper.ts';

/** Optional overrides and repository references for forking a conversation node. */
export interface ForkConversationNodeOptions {
  title?: string;
  provider?: ProviderId;
  modelId?: string;
  turnsRepo?: Pick<TurnsRepository, 'listNodeTranscript'>;
  dagRepo?: DagRepository;
  projectId?: string;
}

/** Created writable child node and `HOT_SWAP_HANDOFF` edge returned by a fork operation. */
export interface ForkConversationNodeResult {
  node: ConversationNodeRecord;
  edge: ConversationEdgeRecord;
}

/** Builds a compact, flat `<MATRIX_COGNITIVE_HANDOFF>` digest for forked writable branches. */
export function buildForkHandoffMarkdown(
  sourceNode: ConversationNodeRecord,
  turnsRepo?: Pick<TurnsRepository, 'listNodeTranscript'>,
): string {
  const incoming = compileParentDigestBody({ sourceNode, reason: 'Forked writable Matrix branch', turnsRepo });
  return mergeHandoffPackets({ incoming, mode: 'overwrite' });
}

/**
 * Forks `sourceNodeId` into a writable `AGENT_BRANCH` Matrix node carrying a compiled
 * `<MATRIX_COGNITIVE_HANDOFF>` packet and linked via a `HOT_SWAP_HANDOFF` edge.
 */
export function executeForkConversationNode(params: {
  dagRepo: DagRepository; projectId?: string; sourceNodeId: string;
  opts?: ForkConversationNodeOptions; nextNodeId: () => string; nextEdgeId: () => string;
}): ForkConversationNodeResult {
  const { dagRepo, sourceNodeId, opts } = params;
  const sourceNode = dagRepo.getNode?.(sourceNodeId)
    ?? (params.projectId ? dagRepo.getWorkspaceGraph(params.projectId, true).nodes.find((n) => n.id === sourceNodeId) : undefined);
  if (!sourceNode) throw new Error(`Source conversation node "${sourceNodeId}" not found.`);

  const now = new Date().toISOString();
  const effectiveProjectId = params.projectId || sourceNode.projectId;
  const handoffMarkdown = buildForkHandoffMarkdown(sourceNode, opts?.turnsRepo);
  const node: ConversationNodeRecord = {
    id: params.nextNodeId(), projectId: effectiveProjectId,
    parentNodeId: sourceNode.id, nodeType: 'AGENT_BRANCH',
    title: opts?.title?.trim() || `Fork: ${sourceNode.title}`, role: sourceNode.role,
    activeProvider: opts?.provider ?? sourceNode.activeProvider,
    activeModelId: opts?.modelId?.trim() || sourceNode.activeModelId,
    cognitiveHandoffMd: handoffMarkdown, memoryNodeIds: [...sourceNode.memoryNodeIds],
    status: 'IDLE', createdAt: now, source: 'matrix', externalId: null, readOnly: false,
  };
  dagRepo.createNode(node);
  const edge: ConversationEdgeRecord = {
    id: params.nextEdgeId(), projectId: effectiveProjectId, sourceNodeId: sourceNode.id,
    targetNodeId: node.id, edgeType: 'HOT_SWAP_HANDOFF',
    metadata: { reason: 'Forked writable Matrix branch', forkedFromSource: sourceNode.source ?? 'matrix', handoffMarkdown },
    createdAt: now,
  };
  dagRepo.createEdge(edge);
  return { node, edge };
}
