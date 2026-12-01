/**
 * @fileoverview Archive, restore, reparenting, cascade deletion, and archived-item listing
 * for Conversation DAG nodes (`conversation_nodes`, `conversation_edges`).
 */
import { randomUUID } from 'node:crypto';
import type { ConversationNodeRecord } from '../../../shared-types/src/index.ts';
import type { MatrixDatabase } from '../connection.ts';

/** Result returned after archiving or restoring one or more DAG nodes. */
export interface NodeArchiveResult { nodeId: string; archivedAt: string | null; affectedNodeIds: string[]; }
/** Result returned after permanently deleting one or more DAG nodes. */
export interface NodeDeleteResult { nodeId: string; deleted: boolean; deletedNodeIds: string[]; reparentedNodeIds: string[]; }
/** Archived conversation nodes summary for the active project. */
export interface ArchivedDagItems {
  nodes: Array<Pick<ConversationNodeRecord, 'id' | 'title' | 'activeProvider' | 'activeModelId' | 'status' | 'archivedAt' | 'createdAt'>>;
}

type SqlRow = Record<string, unknown>;

/** Lifecycle repository managing soft-archive and hard-delete operations for DAG entities. */
export class DagLifecycleRepository {
  readonly #db: MatrixDatabase;
  constructor(db: MatrixDatabase) { this.#db = db; }

  /** Collects `rootId` and all descendant node IDs via `parent_node_id` and directed outgoing edges. */
  private collectSubtreeIds(rootId: string): string[] {
    const visited = new Set<string>([rootId]);
    const queue = [rootId];
    const childByParent = this.#db.raw.prepare('SELECT id FROM conversation_nodes WHERE parent_node_id = ?');
    const childByEdge = this.#db.raw.prepare('SELECT target_node_id AS id FROM conversation_edges WHERE source_node_id = ?');
    for (let i = 0; i < queue.length; i += 1) {
      const cur = queue[i]!;
      for (const row of [...(childByParent.all(cur) as SqlRow[]), ...(childByEdge.all(cur) as SqlRow[])]) {
        const cid = String(row.id);
        if (!visited.has(cid)) { visited.add(cid); queue.push(cid); }
      }
    }
    return Array.from(visited);
  }

  /** Soft-archives or restores a conversation node, optionally cascading to descendants or reparenting children. */
  setNodeArchived(nodeId: string, archived: boolean, cascade = false): NodeArchiveResult {
    const target = this.#db.raw.prepare('SELECT id, project_id, parent_node_id FROM conversation_nodes WHERE id = ?').get(nodeId) as SqlRow | undefined;
    if (!target) throw new Error(`Conversation node "${nodeId}" not found.`);
    const archivedAt = archived ? new Date().toISOString() : null;
    const ids = cascade ? this.collectSubtreeIds(nodeId) : [nodeId];
    this.#db.transaction(() => {
      const stmt = this.#db.raw.prepare('UPDATE conversation_nodes SET archived_at = ? WHERE id = ?');
      for (const id of ids) stmt.run(archivedAt, id);
    });
    return { nodeId, archivedAt, affectedNodeIds: ids };
  }

  /** Permanently deletes a conversation node (reparenting children by default or cascading subtree). Preserves `usage_ledger`. */
  deleteNode(nodeId: string, cascade = false): NodeDeleteResult {
    const target = this.#db.raw.prepare('SELECT id, project_id, parent_node_id FROM conversation_nodes WHERE id = ?').get(nodeId) as SqlRow | undefined;
    if (!target) return { nodeId, deleted: false, deletedNodeIds: [], reparentedNodeIds: [] };
    const projectId = String(target.project_id);
    const parentId = (target.parent_node_id as string | null) ?? null;
    const toDelete = cascade ? this.collectSubtreeIds(nodeId) : [nodeId];
    const deleteSet = new Set(toDelete);
    const reparentedNodeIds: string[] = [];

    this.#db.transaction(() => {
      if (!cascade) {
        const directChildren = this.#db.raw.prepare('SELECT id FROM conversation_nodes WHERE parent_node_id = ?').all(nodeId) as SqlRow[];
        for (const ch of directChildren) reparentedNodeIds.push(String(ch.id));
        this.#db.raw.prepare('UPDATE conversation_nodes SET parent_node_id = ? WHERE parent_node_id = ?').run(parentId, nodeId);
        const inEdges = this.#db.raw.prepare('SELECT source_node_id, edge_type FROM conversation_edges WHERE target_node_id = ?').all(nodeId) as SqlRow[];
        const outEdges = this.#db.raw.prepare('SELECT target_node_id, edge_type FROM conversation_edges WHERE source_node_id = ?').all(nodeId) as SqlRow[];
        const existsEdge = this.#db.raw.prepare('SELECT 1 FROM conversation_edges WHERE source_node_id = ? AND target_node_id = ? LIMIT 1');
        const insertEdge = this.#db.raw.prepare('INSERT INTO conversation_edges (id, project_id, source_node_id, target_node_id, edge_type, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
        const now = new Date().toISOString();
        const sources = inEdges.length > 0 ? inEdges.map((r) => String(r.source_node_id)) : (parentId ? [parentId] : []);
        for (const src of sources) {
          for (const out of outEdges) {
            const dst = String(out.target_node_id);
            if (src !== dst && !deleteSet.has(src) && !deleteSet.has(dst) && !existsEdge.get(src, dst)) {
              insertEdge.run(`edge-reparent-${randomUUID().slice(0, 8)}`, projectId, src, dst, String(out.edge_type || 'SEQUENTIAL'), JSON.stringify({ reparentedFrom: nodeId }), now);
            }
          }
        }
      }
      for (const id of toDelete) {
        this.#db.raw.prepare('DELETE FROM conversation_edges WHERE source_node_id = ? OR target_node_id = ?').run(id, id);
        this.#db.raw.prepare('DELETE FROM node_turns WHERE conversation_node_id = ?').run(id);
      }
      for (const id of toDelete) {
        this.#db.raw.prepare('UPDATE conversation_nodes SET parent_node_id = NULL WHERE parent_node_id = ?').run(id);
      }
      for (const id of toDelete) {
        this.#db.raw.prepare('DELETE FROM conversation_nodes WHERE id = ?').run(id);
      }
    });
    return { nodeId, deleted: true, deletedNodeIds: toDelete, reparentedNodeIds };
  }

  /** Lists archived conversation nodes for the active project. */
  listArchived(projectId: string): ArchivedDagItems {
    const nRows = this.#db.raw.prepare('SELECT id, title, active_provider, active_model_id, status, archived_at, created_at FROM conversation_nodes WHERE project_id = ? AND archived_at IS NOT NULL ORDER BY archived_at DESC').all(projectId) as SqlRow[];
    return {
      nodes: nRows.map((r) => ({ id: String(r.id), title: String(r.title), activeProvider: r.active_provider as ConversationNodeRecord['activeProvider'], activeModelId: String(r.active_model_id), status: r.status as ConversationNodeRecord['status'], archivedAt: (r.archived_at as string | null) ?? null, createdAt: String(r.created_at) })),
    };
  }
}
