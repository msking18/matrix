/** @fileoverview Project conversation graph overlay service managing phases, groups, cognitive handoff links, ephemeral node purging, and project creation/cloning. */
import { resolve } from 'node:path';
import type { AgentRole, ConversationEdgeRecord, ConversationNodeRecord, ProviderId } from '../../../../../packages/shared-types/src/index.ts';
import type { DagRepository, MatrixDatabase, TurnsRepository } from '../../../../../packages/storage/src/index.ts';
import type { ReactFlowGraphPayload } from '../../ipc/ipc-contracts.ts';
import type { WorkspaceContextPayload, WorkspaceService } from '../workspace/workspace-service.ts';
import {
  executeForkConversationNode,
  type ForkConversationNodeOptions,
  type ForkConversationNodeResult,
} from './project-graph-fork.helper.ts';
import { openOrCreateProjectWorkspace, type OpenOrCreateProjectInput } from './project-init-helper.ts';
import {
  assertTemporaryLinkAllowed, compileParentDigestBody, mergeHandoffPackets, pruneTargetNodeHandoffDb, wouldCreateCycle,
} from './cognitive-handoff.helper.ts';
import {
  applyLayoutToState, BUILTIN_PHASES, deleteGroupFromState, enrichFlowGraph,
  loadGraphOverlayState, normalizePhaseTag, registerCustomPhase, removeOverlayNodes, resolveNodeOverlay, saveGraphOverlayState, upsertGroupInState,
  type ConversationGroupRecord, type ConversationNodeOverlay, type ConversationPhase,
  type GraphOverlayState, type GroupColor, type ProjectSummaryCard,
} from './project-graph-overlay.helper.ts';

export { BUILTIN_PHASES, normalizePhaseTag };

export type {
  ConversationGroupRecord, ConversationNodeOverlay, ConversationPhase,
  ForkConversationNodeOptions, ForkConversationNodeResult,
  GroupColor, OpenOrCreateProjectInput, ProjectSummaryCard,
};

/** Manages `.matrix/conversation-graph.json` overlays, node linking, ephemeral cleanup, and project creation. */
export class ProjectGraphService {
  private workspaceDir: string;
  private readonly seedDemo: boolean;
  private readonly defaultDagRepo?: DagRepository;
  private readonly defaultProjectId?: string;
  private state: GraphOverlayState = { groups: [], nodeMeta: {}, nodePositions: {}, customPhases: [] };
  private seq = 0;

  /** @param workspaceDir Initial workspace directory path. */
  constructor(workspaceDir: string, options?: { seedDemo?: boolean; dagRepo?: DagRepository; projectId?: string }) {
    this.workspaceDir = resolve(workspaceDir);
    this.seedDemo = Boolean(options?.seedDemo);
    this.defaultDagRepo = options?.dagRepo;
    this.defaultProjectId = options?.projectId;
    this.loadState();
  }
  /** Switches active workspace directory and reloads persisted graph overlays. */
  setWorkspaceDir(dir: string): void { this.workspaceDir = resolve(dir); this.loadState(); }
  /** Returns the phase, group assignment, and temporary flag overlay for a conversation node. */
  getNodeOverlay(nodeId: string): ConversationNodeOverlay { return resolveNodeOverlay(this.state, this.seedDemo, nodeId); }
  /** Returns `true` when the target conversation node is marked as an ephemeral/temporary thread. */
  isTemporaryNode(nodeId: string): boolean { return Boolean(this.getNodeOverlay(nodeId).isTemporary); }
  /** Lists all conversation groups configured for the active project workspace. */
  listGroups(): ConversationGroupRecord[] { return this.state.groups.map((g) => ({ ...g })); }
  /** Lists all per-project custom phase tags configured in `.matrix/conversation-graph.json`. */
  listCustomPhases(): string[] { return [...this.state.customPhases]; }
  /** Enriches a React Flow graph payload with phase, group metadata, custom tags, saved coordinates, and temporary flags. */
  enrichFlowGraph(graph: ReactFlowGraphPayload): ReactFlowGraphPayload & { groups: ConversationGroupRecord[]; customPhases: string[] } { return enrichFlowGraph(graph, this.state, this.seedDemo); }
  /** Creates a new conversation node, persists its phase/group/ephemeral overlay, and optionally links a parent node. */
  createConversationNode(dagRepo: DagRepository, projectId: string, input: { title: string; phase?: ConversationPhase; role?: AgentRole; provider?: ProviderId; modelId?: string; apiKeyId?: string | null; thinkingLevel?: import('../../../../packages/shared-types/src/index.ts').ThinkingLevel; orchestrateEnabled?: boolean; groupId?: string | null; parentNodeId?: string | null; isTemporary?: boolean; nodeType?: ConversationNodeRecord['nodeType'] }, turnsRepo?: Pick<TurnsRepository, 'listNodeTranscript'>): { node: ConversationNodeRecord; overlay: ConversationNodeOverlay; edge?: ConversationEdgeRecord; handoffMarkdown?: string } {
    const title = input?.title?.trim() ?? '';
    if (!title) throw new Error('Conversation node title must be non-empty');
    if (input.parentNodeId) {
      const parentOv = this.getNodeOverlay(input.parentNodeId);
      const parentNode = dagRepo.getNode?.(input.parentNodeId) ?? dagRepo.getWorkspaceGraph(projectId, true).nodes.find((n) => n.id === input.parentNodeId);
      assertTemporaryLinkAllowed(parentNode?.title || input.parentNodeId, parentOv.isTemporary, Boolean(input.isTemporary));
    }
    const node: ConversationNodeRecord = {
      id: `node-conv-${Date.now().toString(36)}-${(++this.seq).toString(36)}`, projectId, parentNodeId: input.parentNodeId ?? null,
      nodeType: input.nodeType ?? (input.parentNodeId ? 'AGENT_BRANCH' : 'ROOT'), title, role: input.role ?? 'coder', activeProvider: input.provider ?? 'gemini',
      activeModelId: input.modelId?.trim() || 'gemini-2.5-pro', activeApiKeyId: input.apiKeyId ?? null, activeThinkingLevel: input.thinkingLevel ?? 'auto', orchestrateEnabled: Boolean(input.orchestrateEnabled), memoryNodeIds: [], status: 'IDLE', createdAt: new Date().toISOString(),
    };
    dagRepo.createNode(node);
    const overlay: ConversationNodeOverlay = { phase: registerCustomPhase(this.state, input.phase ?? 'DESIGN'), groupId: input.groupId ?? null, isTemporary: Boolean(input.isTemporary) };
    this.state.nodeMeta[node.id] = overlay; this.saveState();
    if (!input.parentNodeId) return { node, overlay };
    const linked = this.linkConversationNodes(dagRepo, projectId, { sourceNodeId: input.parentNodeId, targetNodeId: node.id, reason: 'Parent conversation branch handoff' }, turnsRepo);
    return { node: { ...node, cognitiveHandoffMd: linked.handoffMarkdown }, overlay, edge: linked.edge, handoffMarkdown: linked.handoffMarkdown };
  }
  /** Updates a conversation node's SQLite title/status/provider/model and/or its persisted phase, group, and temporary overlay. */
  updateConversationNode(db: MatrixDatabase, input: { nodeId: string; title?: string; status?: 'IDLE' | 'COMPLETED'; phase?: ConversationPhase; groupId?: string | null; isTemporary?: boolean; provider?: ProviderId; modelId?: string; apiKeyId?: string | null; thinkingLevel?: string; orchestrateEnabled?: boolean; orchestrationOverride?: import('../../../../../packages/shared-types/src/index.ts').ChatOrchestrationOverride }): { nodeId: string; title?: string; status?: 'IDLE' | 'COMPLETED'; overlay: ConversationNodeOverlay; customPhases: string[] } {
    const cur = this.getNodeOverlay(input.nodeId), nextTitle = input.title?.trim(), nextModelId = input.modelId?.trim();
    const nextStatus = input.status === 'IDLE' || input.status === 'COMPLETED' ? input.status : undefined;
    const sets: string[] = [], params: Array<string | number | null> = [];
    if (nextTitle) { sets.push('title = ?'); params.push(nextTitle); }
    if (nextStatus) { sets.push('status = ?'); params.push(nextStatus); }
    if (input.provider) { sets.push('active_provider = ?'); params.push(input.provider); }
    if (nextModelId) { sets.push('active_model_id = ?'); params.push(nextModelId); }
    if (input.apiKeyId !== undefined) { sets.push('active_api_key_id = ?'); params.push(input.apiKeyId ?? null); }
    if (input.thinkingLevel) { sets.push('active_thinking_level = ?'); params.push(input.thinkingLevel); }
    if (input.orchestrateEnabled !== undefined) { sets.push('orchestrate_enabled = ?'); params.push(input.orchestrateEnabled ? 1 : 0); }
    if (input.orchestrationOverride !== undefined) { sets.push('orchestration_json = ?'); params.push(input.orchestrationOverride ? JSON.stringify(input.orchestrationOverride) : null); }
    if (sets.length > 0) db.raw.prepare(`UPDATE conversation_nodes SET ${sets.join(', ')} WHERE id = ?`).run(...params, input.nodeId);
    const nextPhase = input.phase !== undefined ? registerCustomPhase(this.state, input.phase) : cur.phase;
    const overlay: ConversationNodeOverlay = {
      phase: nextPhase, groupId: input.groupId !== undefined ? input.groupId : cur.groupId,
      isTemporary: input.isTemporary !== undefined ? Boolean(input.isTemporary) : cur.isTemporary,
    };
    this.state.nodeMeta[input.nodeId] = overlay; this.saveState();
    return { nodeId: input.nodeId, ...(nextTitle ? { title: nextTitle } : {}), ...(nextStatus ? { status: nextStatus } : {}), overlay, customPhases: [...this.state.customPhases] };
  }
  /** Connects two conversation nodes with a `HOT_SWAP_HANDOFF` edge and synthesizes a compact `<MATRIX_COGNITIVE_HANDOFF>` digest. */
  linkConversationNodes(dagRepo: DagRepository, projectId: string, input: { sourceNodeId: string; targetNodeId: string; reason?: string; handoffMode?: 'merge' | 'overwrite' }, turnsRepo?: Pick<TurnsRepository, 'listNodeTranscript' | 'createTurn'>, db?: MatrixDatabase): { edge: ConversationEdgeRecord; handoffMarkdown: string; unlinkedSourceIds?: string[] } {
    if (!input.sourceNodeId || !input.targetNodeId || input.sourceNodeId === input.targetNodeId) throw new Error('Source and target conversation nodes must be distinct');
    const { nodes, edges } = dagRepo.getWorkspaceGraph(projectId, true);
    const sourceNode = nodes.find((n) => n.id === input.sourceNodeId), targetNode = nodes.find((n) => n.id === input.targetNodeId);
    if (!sourceNode || !targetNode) throw new Error('Both source and target conversation nodes must exist in the workspace graph');
    const srcOv = this.getNodeOverlay(sourceNode.id), dstOv = this.getNodeOverlay(targetNode.id);
    assertTemporaryLinkAllowed(sourceNode.title, srcOv.isTemporary, dstOv.isTemporary);
    if (wouldCreateCycle(nodes, edges, sourceNode.id, targetNode.id)) throw new Error('Cannot link conversation nodes: link would create a cycle in the DAG.');

    const mode = input.handoffMode === 'overwrite' ? 'overwrite' : 'merge';
    const unlinkedSourceIds: string[] = [];
    if (db) {
      db.raw.prepare('DELETE FROM conversation_edges WHERE source_node_id = ? AND target_node_id = ?').run(sourceNode.id, targetNode.id);
      if (mode === 'overwrite') {
        const priorRows = db.raw.prepare('SELECT DISTINCT source_node_id FROM conversation_edges WHERE target_node_id = ? AND source_node_id != ?').all(targetNode.id, sourceNode.id) as Array<{ source_node_id?: string }>;
        for (const r of priorRows) if (r.source_node_id) unlinkedSourceIds.push(r.source_node_id);
        db.raw.prepare('DELETE FROM conversation_edges WHERE target_node_id = ?').run(targetNode.id);
        db.raw.prepare('UPDATE conversation_nodes SET parent_node_id = ? WHERE id = ?').run(sourceNode.id, targetNode.id);
      }
    }
    const reason = input.reason?.trim() || 'Linked upstream conversation context';
    const incoming = compileParentDigestBody({ sourceNode, sourcePhase: srcOv.phase, reason, turnsRepo });
    const handoffMarkdown = mergeHandoffPackets({ existingMd: targetNode.cognitiveHandoffMd, incoming, mode });
    const now = new Date().toISOString();
    const edge: ConversationEdgeRecord = { id: `edge-link-${Date.now().toString(36)}-${(++this.seq).toString(36)}`, projectId, sourceNodeId: sourceNode.id, targetNodeId: targetNode.id, edgeType: 'HOT_SWAP_HANDOFF', metadata: { reason, handoffMarkdown }, createdAt: now };
    dagRepo.createEdge(edge); dagRepo.updateNodeStatus(targetNode.id, targetNode.status, { cognitiveHandoffMd: handoffMarkdown });
    this.state.nodeMeta[targetNode.id] = { ...dstOv, handoffUpdatedAt: now }; this.saveState();
    if (turnsRepo && 'createTurn' in turnsRepo && typeof turnsRepo.createTurn === 'function' && turnsRepo.listNodeTranscript(targetNode.id).length > 0) {
      turnsRepo.createTurn({ projectId, conversationNodeId: targetNode.id, role: 'system', status: 'COMPLETED', provider: targetNode.activeProvider, modelId: targetNode.activeModelId, content: `[HANDOFF_LINKED] ${mode === 'overwrite' ? 'Replaced' : 'Merged'} context from \`${sourceNode.title}\` (\`${sourceNode.id}\`) into this conversation.` });
    }
    return { edge, handoffMarkdown, ...(unlinkedSourceIds.length ? { unlinkedSourceIds } : {}) };
  }
  /** Forks an existing (including read-only imported) conversation node into a writable `AGENT_BRANCH` Matrix node. */
  forkConversationNode(dagRepo: DagRepository, projectId: string, sourceNodeId: string, opts?: ForkConversationNodeOptions): ForkConversationNodeResult;
  forkConversationNode(sourceNodeId: string, opts?: ForkConversationNodeOptions): ForkConversationNodeResult;
  forkConversationNode(
    arg1: DagRepository | string, arg2: string, arg3?: string | ForkConversationNodeOptions, arg4?: ForkConversationNodeOptions,
  ): ForkConversationNodeResult {
    const hasRepoArg = typeof arg1 !== 'string';
    const dagRepo = hasRepoArg ? arg1 : ((arg2 as unknown as ForkConversationNodeOptions | undefined)?.dagRepo ?? this.defaultDagRepo);
    if (!dagRepo) throw new Error('forkConversationNode requires a DagRepository instance.');
    const projectId = hasRepoArg ? arg2 : ((arg2 as unknown as ForkConversationNodeOptions | undefined)?.projectId ?? this.defaultProjectId ?? '');
    const sourceNodeId = hasRepoArg ? String(arg3 ?? '') : arg1;
    const opts = hasRepoArg ? arg4 : (typeof arg2 === 'object' ? arg2 as ForkConversationNodeOptions : undefined);
    const res = executeForkConversationNode({
      dagRepo, projectId, sourceNodeId, opts,
      nextNodeId: () => `node-fork-${Date.now().toString(36)}-${(++this.seq).toString(36)}`,
      nextEdgeId: () => `edge-fork-${Date.now().toString(36)}-${(++this.seq).toString(36)}`,
    });
    const srcOverlay = this.getNodeOverlay(sourceNodeId);
    this.state.nodeMeta[res.node.id] = { phase: srcOverlay.phase, groupId: srcOverlay.groupId, isTemporary: false };
    this.saveState();
    return res;
  }
  /** Removes directed conversation edges between `sourceNodeId` and `targetNodeId` and prunes the unlinked handoff section. */
  unlinkConversationNodes(db: MatrixDatabase, input: { sourceNodeId: string; targetNodeId: string }): { unlinked: boolean } {
    const res = db.raw.prepare('DELETE FROM conversation_edges WHERE source_node_id = ? AND target_node_id = ?').run(input.sourceNodeId, input.targetNodeId);
    pruneTargetNodeHandoffDb(db, input.targetNodeId, input.sourceNodeId);
    return { unlinked: Number(res.changes ?? 0) > 0 };
  }
  /** Creates or updates a conversation group cluster and persists state. */
  upsertGroup(input: { id?: string; name: string; color?: GroupColor; description?: string }): ConversationGroupRecord {
    const record = upsertGroupInState(this.state, input, () => `grp-${Date.now().toString(36)}-${(++this.seq).toString(36)}`);
    this.saveState(); return record;
  }
  /** Deletes a conversation group cluster and clears its `groupId` from any assigned node overlays. */
  deleteGroup(groupId: string): { deleted: boolean } {
    if (!deleteGroupFromState(this.state, groupId)) return { deleted: false };
    this.saveState(); return { deleted: true };
  }
  /** Purges temporary conversation nodes and incident edges while preserving `usage_ledger` FinOps history. */
  purgeTemporaryNodes(db: MatrixDatabase, nodeId?: string): { purgedCount: number; purgedNodeIds: string[] } {
    const purgedNodeIds = Object.keys(this.state.nodeMeta).filter((id) => this.state.nodeMeta[id]?.isTemporary && (!nodeId || id === nodeId));
    if (purgedNodeIds.length === 0) return { purgedCount: 0, purgedNodeIds: [] };
    db.transaction(() => {
      for (const id of purgedNodeIds) {
        const targets = db.raw.prepare('SELECT DISTINCT target_node_id FROM conversation_edges WHERE source_node_id = ?').all(id) as Array<{ target_node_id?: string }>;
        for (const t of targets) if (t.target_node_id && !purgedNodeIds.includes(t.target_node_id)) pruneTargetNodeHandoffDb(db, t.target_node_id, id);
        db.raw.prepare('DELETE FROM conversation_edges WHERE source_node_id = ? OR target_node_id = ?').run(id, id);
        db.raw.prepare('UPDATE conversation_nodes SET parent_node_id = NULL WHERE parent_node_id = ?').run(id);
        db.raw.prepare('DELETE FROM conversation_nodes WHERE id = ?').run(id);
        delete this.state.nodeMeta[id]; delete this.state.nodePositions[id];
      }
    });
    this.saveState(); return { purgedCount: purgedNodeIds.length, purgedNodeIds };
  }
  /** Persists or resets custom canvas `(x, y)` coordinates for conversation graph nodes. */
  saveLayout(input: { positions: Record<string, { x: number; y: number }>; reset?: boolean }): { savedCount: number; positions: Record<string, { x: number; y: number }> } {
    const res = applyLayoutToState(this.state, input);
    this.saveState(); return res;
  }
  /** Removes persisted overlays and canvas positions for permanently deleted node IDs. */
  cleanupRemovedNodes(nodeIds: string[]): void { if (removeOverlayNodes(this.state, nodeIds)) this.saveState(); }
  /** Opens an existing local project, initializes a new project directory, or clones a remote Git repository. */
  async openOrCreateProject(workspaceService: WorkspaceService, input: OpenOrCreateProjectInput): Promise<WorkspaceContextPayload> { return openOrCreateProjectWorkspace(workspaceService, input, (dir) => this.setWorkspaceDir(dir)); }
  private loadState(): void { this.state = loadGraphOverlayState(this.workspaceDir, this.seedDemo); }
  private saveState(): void { saveGraphOverlayState(this.workspaceDir, this.state); }
}
