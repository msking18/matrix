/**
 * @fileoverview Repository for the workspace Conversation DAG
 * (`conversation_nodes` and `conversation_edges` tables).
 */

import type {
  AgentRole, ConversationEdgeRecord, ConversationEdgeType, ConversationNodeRecord,
  ConversationNodeStatus, ConversationNodeType, ConversationSource, ProviderId, ThinkingLevel,
} from '../../../shared-types/src/index.ts';
import type { MatrixDatabase } from '../connection.ts';

/** Optional node metadata fields updated alongside a status transition. */
export interface NodeStatusUpdates {
  activeProvider?: ProviderId;
  activeModelId?: string;
  activeApiKeyId?: string | null;
  cognitiveHandoffMd?: string | null;
  checkpointTreeHash?: string | null;
}

/** Complete workspace graph snapshot containing all nodes and edges for a project. */
export interface WorkspaceGraphSnapshot {
  projectId: string;
  nodes: ConversationNodeRecord[];
  edges: ConversationEdgeRecord[];
}

type SqlRow = Record<string, unknown>;

function mapNodeRow(row: SqlRow): ConversationNodeRecord {
  const memoryRaw = (row.memory_node_ids_json as string | null) ?? '[]';
  return {
    id: String(row.id), projectId: String(row.project_id),
    parentNodeId: (row.parent_node_id as string | null) ?? null,
    nodeType: row.node_type as ConversationNodeType, title: String(row.title), role: row.role as AgentRole,
    activeProvider: row.active_provider as ProviderId, activeModelId: String(row.active_model_id),
    activeApiKeyId: (row.active_api_key_id as string | null) ?? null,
    isolatedWorkspacePath: (row.isolated_workspace_path as string | null) ?? null,
    vcsBranchOrChangeId: (row.vcs_branch_or_change_id as string | null) ?? null,
    checkpointTreeHash: (row.checkpoint_tree_hash as string | null) ?? null,
    cognitiveHandoffMd: (row.cognitive_handoff_md as string | null) ?? null,
    memoryNodeIds: JSON.parse(memoryRaw) as string[], status: row.status as ConversationNodeStatus,
    createdAt: String(row.created_at), archivedAt: (row.archived_at as string | null) ?? null,
    source: (row.source as ConversationSource | null) ?? 'matrix',
    externalId: (row.external_id as string | null) ?? null,
    readOnly: Boolean(row.read_only),
    activeThinkingLevel: (row.active_thinking_level as ThinkingLevel | null) ?? 'auto',
    orchestrateEnabled: Boolean(row.orchestrate_enabled),
    ...(row.orchestration_json ? { orchestrationOverride: JSON.parse(String(row.orchestration_json)) } : {}),
  };
}

function mapEdgeRow(row: SqlRow): ConversationEdgeRecord {
  const metaRaw = row.metadata_json as string | null;
  return {
    id: String(row.id), projectId: String(row.project_id),
    sourceNodeId: String(row.source_node_id), targetNodeId: String(row.target_node_id),
    edgeType: row.edge_type as ConversationEdgeType,
    metadata: metaRaw ? (JSON.parse(metaRaw) as Record<string, unknown>) : undefined,
    createdAt: String(row.created_at),
  };
}

const NODE_UPDATE_COLUMNS: Array<[keyof NodeStatusUpdates, string]> = [
  ['activeProvider', 'active_provider'],
  ['activeModelId', 'active_model_id'],
  ['activeApiKeyId', 'active_api_key_id'],
  ['cognitiveHandoffMd', 'cognitive_handoff_md'],
  ['checkpointTreeHash', 'checkpoint_tree_hash'],
];

/**
 * Persistence repository for Conversation DAG nodes and edges.
 */
export class DagRepository {
  readonly #db: MatrixDatabase;

  /** @param db Connected `MatrixDatabase` instance. */
  constructor(db: MatrixDatabase) {
    this.#db = db;
  }

  /** Inserts a new conversation DAG node record. */
  createNode(node: ConversationNodeRecord): void {
    this.#db.raw.prepare(`
      INSERT INTO conversation_nodes (
        id, project_id, parent_node_id, node_type, title, role,
        active_provider, active_model_id, active_api_key_id,
        isolated_workspace_path, vcs_branch_or_change_id, checkpoint_tree_hash,
        cognitive_handoff_md, memory_node_ids_json, status, created_at,
        source, external_id, read_only, active_thinking_level, orchestrate_enabled, orchestration_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      node.id, node.projectId, node.parentNodeId ?? null,
      node.nodeType, node.title, node.role,
      node.activeProvider, node.activeModelId, node.activeApiKeyId ?? null,
      node.isolatedWorkspacePath ?? null, node.vcsBranchOrChangeId ?? null,
      node.checkpointTreeHash ?? null, node.cognitiveHandoffMd ?? null,
      JSON.stringify(node.memoryNodeIds), node.status, node.createdAt,
      node.source ?? 'matrix', node.externalId ?? null, node.readOnly ? 1 : 0,
      node.activeThinkingLevel ?? 'auto', node.orchestrateEnabled ? 1 : 0,
      node.orchestrationOverride ? JSON.stringify(node.orchestrationOverride) : null
    );
  }

  /** Loads a single conversation DAG node by ID, or `null` if not found. */
  getNode(nodeId: string): ConversationNodeRecord | null {
    const row = this.#db.raw.prepare('SELECT * FROM conversation_nodes WHERE id = ?').get(nodeId) as SqlRow | undefined;
    return row ? mapNodeRow(row) : null;
  }

  /** Finds an existing node by `(projectId, source, externalId)` for idempotent re-import deduplication. */
  findNodeByExternalId(
    projectId: string,
    source: ConversationSource,
    externalId: string,
  ): ConversationNodeRecord | null {
    const row = this.#db.raw
      .prepare('SELECT * FROM conversation_nodes WHERE project_id = ? AND source = ? AND external_id = ? LIMIT 1')
      .get(projectId, source, externalId) as SqlRow | undefined;
    return row ? mapNodeRow(row) : null;
  }

  /** Updates a node's lifecycle status and optional provider/model/handoff/checkpoint fields. */
  updateNodeStatus(
    nodeId: string,
    status: ConversationNodeStatus,
    updates?: NodeStatusUpdates
  ): void {
    const sets: string[] = ['status = ?'];
    const params: Array<string | null> = [status];
    if (updates) {
      for (const [prop, col] of NODE_UPDATE_COLUMNS) {
        if (updates[prop] !== undefined) {
          sets.push(`${col} = ?`);
          params.push(updates[prop] ?? null);
        }
      }
    }
    params.push(nodeId);
    this.#db.raw.prepare(`UPDATE conversation_nodes SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  }

  /** Inserts a directed edge between two conversation DAG nodes. */
  createEdge(edge: ConversationEdgeRecord): void {
    this.#db.raw.prepare(`
      INSERT INTO conversation_edges (
        id, project_id, source_node_id, target_node_id, edge_type, metadata_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      edge.id, edge.projectId, edge.sourceNodeId, edge.targetNodeId, edge.edgeType,
      edge.metadata !== undefined ? JSON.stringify(edge.metadata) : null, edge.createdAt
    );
  }

  /** Loads all DAG nodes and edges belonging to a workspace project. */
  getWorkspaceGraph(projectId: string, includeArchived = false): WorkspaceGraphSnapshot {
    const whereArch = includeArchived ? '' : ' AND archived_at IS NULL';
    const nodeRows = this.#db.raw
      .prepare(`SELECT * FROM conversation_nodes WHERE project_id = ?${whereArch} ORDER BY created_at ASC, id ASC`)
      .all(projectId) as SqlRow[];
    const keptIds = new Set(nodeRows.map((r) => String(r.id)));
    const edgeRows = this.#db.raw
      .prepare('SELECT * FROM conversation_edges WHERE project_id = ? ORDER BY created_at ASC, id ASC')
      .all(projectId) as SqlRow[];
    const edges = edgeRows.map(mapEdgeRow).filter((e) => includeArchived || (keptIds.has(e.sourceNodeId) && keptIds.has(e.targetNodeId)));
    return { projectId, nodes: nodeRows.map(mapNodeRow), edges };
  }
}
