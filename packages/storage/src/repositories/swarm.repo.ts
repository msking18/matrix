/**
 * @fileoverview SQLite repository for swarm sessions, workers, IPC envelopes, and artifacts.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { MatrixDatabase } from '../connection.ts';
import {
  evaluatePeerRounds, mapArtifactMetaRow, mapArtifactRow, mapMessageRow,
  mapSessionRow, mapWorkerRow, type PeerMsgRow, safeJsonParse, type SqlRow,
} from './swarm-mappers.helper.ts';
import type {
  AgentArtifactKind, AgentArtifactRecord, AgentMessageRecord, CreateAgentArtifactInput,
  CreateAgentMessageInput, CreateSwarmSessionInput, CreateSwarmWorkerInput,
  SwarmSessionRecord, SwarmWorkerRecord,
} from './swarm-types.ts';

const INS_SESSION = `INSERT INTO swarm_sessions (id, project_id, parent_node_id, title, description, status, isolation_mode, budget_usd, budget_tokens, spent_usd, spent_tokens, max_concurrent_workers, contract_lock_json, merge_report_json, created_at, updated_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const INS_WORKER = `INSERT INTO swarm_workers (id, swarm_id, name, role, status, isolation_mode, task_id, worktree_path, vcs_branch, base_revision_id, edited_files_json, total_tokens, cost_usd, output_artifact_id, error, created_at, updated_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const INS_MSG = `INSERT INTO agent_messages (id, project_id, swarm_id, from_agent_id, from_name, to_target, task_id, kind, summary, artifact_ids_json, file_paths_json, round_number, delivered_to_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const INS_ART = `INSERT INTO agent_artifacts (id, project_id, swarm_id, owner_agent_id, kind, title, content, byte_length, sha256, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/** Persistence repository for swarm teams, worker state, IPC messages, and artifacts. */
export class SwarmRepository {
  readonly #db: MatrixDatabase;
  constructor(db: MatrixDatabase) { this.#db = db; }

  createSession(input: CreateSwarmSessionInput): SwarmSessionRecord {
    const id = input.id?.trim() || randomUUID(), now = new Date().toISOString();
    this.#db.raw.prepare(INS_SESSION).run(
      id, input.projectId, input.parentNodeId ?? null, input.title.trim(), input.description ?? '',
      input.status ?? 'RUNNING', input.isolationMode ?? 'shared', input.budgetUsd ?? null, input.budgetTokens ?? null,
      input.spentUsd ?? 0, input.spentTokens ?? 0, input.maxConcurrentWorkers ?? 4,
      input.contractLockJson ?? null, input.mergeReportJson ?? null, now, now, null,
    );
    return this.getSession(id)!;
  }

  getSession(swarmId: string): SwarmSessionRecord | null {
    const row = this.#db.raw.prepare('SELECT * FROM swarm_sessions WHERE id = ?').get(swarmId) as SqlRow | undefined;
    return row ? mapSessionRow(row) : null;
  }

  listSessions(projectId: string, parentNodeId?: string): SwarmSessionRecord[] {
    const clauses = ['project_id = ?'], params: (string | number | null)[] = [projectId];
    if (parentNodeId !== undefined) { clauses.push('parent_node_id IS ?'); params.push(parentNodeId ?? null); }
    const rows = this.#db.raw.prepare(`SELECT * FROM swarm_sessions WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, rowid DESC`).all(...params) as SqlRow[];
    return rows.map(mapSessionRow);
  }

  updateSession(swarmId: string, patch: Partial<Pick<SwarmSessionRecord, 'status' | 'spentUsd' | 'spentTokens' | 'contractLockJson' | 'mergeReportJson' | 'completedAt'>>): SwarmSessionRecord {
    const cur = this.getSession(swarmId);
    if (!cur) throw new Error(`Swarm session "${swarmId}" not found`);
    const sets = ['updated_at = ?'], params: (string | number | null)[] = [new Date().toISOString()];
    if (patch.status !== undefined) { sets.push('status = ?'); params.push(patch.status); }
    if (patch.spentUsd !== undefined) { sets.push('spent_usd = ?'); params.push(patch.spentUsd); }
    if (patch.spentTokens !== undefined) { sets.push('spent_tokens = ?'); params.push(patch.spentTokens); }
    if (patch.contractLockJson !== undefined) { sets.push('contract_lock_json = ?'); params.push(patch.contractLockJson); }
    if (patch.mergeReportJson !== undefined) { sets.push('merge_report_json = ?'); params.push(patch.mergeReportJson); }
    if (patch.completedAt !== undefined) { sets.push('completed_at = ?'); params.push(patch.completedAt); }
    params.push(swarmId);
    this.#db.raw.prepare(`UPDATE swarm_sessions SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    return this.getSession(swarmId)!;
  }

  addSpend(swarmId: string, deltaUsd: number, deltaTokens: number): SwarmSessionRecord {
    const now = new Date().toISOString();
    this.#db.raw.prepare('UPDATE swarm_sessions SET spent_usd = spent_usd + ?, spent_tokens = spent_tokens + ?, updated_at = ? WHERE id = ?')
      .run(deltaUsd, deltaTokens, now, swarmId);
    const updated = this.getSession(swarmId);
    if (!updated) throw new Error(`Swarm session "${swarmId}" not found`);
    return updated;
  }

  createWorker(input: CreateSwarmWorkerInput): SwarmWorkerRecord {
    const id = input.id?.trim() || randomUUID(), now = new Date().toISOString();
    this.#db.raw.prepare(INS_WORKER).run(
      id, input.swarmId, input.name.trim(), input.role.trim(), input.status ?? 'QUEUED',
      input.isolationMode ?? 'shared', input.taskId ?? null, input.worktreePath ?? null,
      input.vcsBranch ?? null, input.baseRevisionId ?? null, JSON.stringify(input.editedFiles ?? []),
      input.totalTokens ?? 0, input.costUsd ?? 0, input.outputArtifactId ?? null, input.error ?? null,
      now, now, null,
    );
    return this.getWorker(id)!;
  }

  getWorker(workerId: string): SwarmWorkerRecord | null {
    const row = this.#db.raw.prepare('SELECT * FROM swarm_workers WHERE id = ?').get(workerId) as SqlRow | undefined;
    return row ? mapWorkerRow(row) : null;
  }

  listWorkers(swarmId: string): SwarmWorkerRecord[] {
    const rows = this.#db.raw.prepare('SELECT * FROM swarm_workers WHERE swarm_id = ? ORDER BY rowid ASC').all(swarmId) as SqlRow[];
    return rows.map(mapWorkerRow);
  }

  updateWorker(workerId: string, patch: Partial<Pick<SwarmWorkerRecord, 'status' | 'taskId' | 'worktreePath' | 'vcsBranch' | 'baseRevisionId' | 'editedFiles' | 'totalTokens' | 'costUsd' | 'outputArtifactId' | 'error' | 'completedAt'>>): SwarmWorkerRecord {
    const cur = this.getWorker(workerId);
    if (!cur) throw new Error(`Swarm worker "${workerId}" not found`);
    const sets = ['updated_at = ?'], params: (string | number | null)[] = [new Date().toISOString()];
    const fieldMap: Array<[keyof typeof patch, string, (val: unknown) => unknown]> = [
      ['status', 'status', (v) => v], ['taskId', 'task_id', (v) => v],
      ['worktreePath', 'worktree_path', (v) => v], ['vcsBranch', 'vcs_branch', (v) => v],
      ['baseRevisionId', 'base_revision_id', (v) => v], ['editedFiles', 'edited_files_json', (v) => JSON.stringify(v)],
      ['totalTokens', 'total_tokens', (v) => v], ['costUsd', 'cost_usd', (v) => v],
      ['outputArtifactId', 'output_artifact_id', (v) => v], ['error', 'error', (v) => v],
      ['completedAt', 'completed_at', (v) => v],
    ];
    for (const [k, col, conv] of fieldMap) {
      if (patch[k] !== undefined) { sets.push(`${col} = ?`); params.push(conv(patch[k]) as string | number | null); }
    }
    params.push(workerId);
    this.#db.raw.prepare(`UPDATE swarm_workers SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    return this.getWorker(workerId)!;
  }

  appendMessage(input: CreateAgentMessageInput): AgentMessageRecord {
    const id = input.id?.trim() || randomUUID(), now = new Date().toISOString();
    this.#db.raw.prepare(INS_MSG).run(
      id, input.projectId, input.swarmId ?? null, input.fromAgentId, input.fromName, input.toTarget,
      input.taskId ?? null, input.kind, input.summary, JSON.stringify(input.artifactIds ?? []),
      JSON.stringify(input.filePaths ?? []), input.roundNumber ?? 1, JSON.stringify(input.deliveredTo ?? []), now,
    );
    const row = this.#db.raw.prepare('SELECT * FROM agent_messages WHERE id = ?').get(id) as SqlRow;
    return mapMessageRow(row);
  }

  listMessages(filter: { projectId: string; swarmId?: string; toTarget?: string; taskId?: string; limit?: number }): AgentMessageRecord[] {
    const clauses = ['project_id = ?'], params: (string | number | null)[] = [filter.projectId];
    if (filter.swarmId !== undefined) { clauses.push('swarm_id = ?'); params.push(filter.swarmId); }
    if (filter.toTarget !== undefined) { clauses.push('to_target = ?'); params.push(filter.toTarget); }
    if (filter.taskId !== undefined) { clauses.push('task_id = ?'); params.push(filter.taskId); }
    const limitClause = filter.limit ? ` LIMIT ${Math.max(1, Math.floor(filter.limit))}` : '';
    const rows = this.#db.raw.prepare(`SELECT * FROM agent_messages WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC, rowid ASC${limitClause}`).all(...params) as SqlRow[];
    return rows.map(mapMessageRow);
  }

  countPeerRounds(swarmId: string, taskId: string | null, agentA: string, agentB: string): number {
    const workers = this.#db.raw.prepare('SELECT id, name FROM swarm_workers WHERE swarm_id = ?').all(swarmId) as Array<{ id: string; name: string }>;
    const allMsgs = this.#db.raw.prepare('SELECT from_agent_id, from_name, to_target, task_id FROM agent_messages WHERE swarm_id = ?').all(swarmId) as PeerMsgRow[];
    return evaluatePeerRounds(workers, allMsgs, taskId, agentA, agentB);
  }

  markMessageDelivered(messageId: string, recipientId: string): void {
    const row = this.#db.raw.prepare('SELECT delivered_to_json FROM agent_messages WHERE id = ?').get(messageId) as { delivered_to_json: string } | undefined;
    if (!row) return;
    const list = safeJsonParse<string[]>(row.delivered_to_json, []);
    if (!list.includes(recipientId)) {
      list.push(recipientId);
      this.#db.raw.prepare('UPDATE agent_messages SET delivered_to_json = ? WHERE id = ?').run(JSON.stringify(list), messageId);
    }
  }

  saveArtifact(input: CreateAgentArtifactInput): AgentArtifactRecord {
    const id = input.id?.trim() || randomUUID(), now = new Date().toISOString();
    const byteLength = Buffer.byteLength(input.content, 'utf8');
    const sha256 = createHash('sha256').update(input.content, 'utf8').digest('hex');
    this.#db.raw.prepare(INS_ART).run(id, input.projectId, input.swarmId ?? null, input.ownerAgentId, input.kind, input.title, input.content, byteLength, sha256, now);
    return { id, projectId: input.projectId, swarmId: input.swarmId ?? null, ownerAgentId: input.ownerAgentId, kind: input.kind, title: input.title, content: input.content, byteLength, sha256, createdAt: now };
  }

  getArtifact(artifactId: string): AgentArtifactRecord | null {
    const row = this.#db.raw.prepare('SELECT * FROM agent_artifacts WHERE id = ?').get(artifactId) as SqlRow | undefined;
    return row ? mapArtifactRow(row) : null;
  }

  listArtifacts(filter: { projectId: string; swarmId?: string; ownerAgentId?: string; kind?: AgentArtifactKind }): Array<Omit<AgentArtifactRecord, 'content'>> {
    const clauses = ['project_id = ?'], params: (string | number | null)[] = [filter.projectId];
    if (filter.swarmId !== undefined) { clauses.push('swarm_id = ?'); params.push(filter.swarmId); }
    if (filter.ownerAgentId !== undefined) { clauses.push('owner_agent_id = ?'); params.push(filter.ownerAgentId); }
    if (filter.kind !== undefined) { clauses.push('kind = ?'); params.push(filter.kind); }
    const rows = this.#db.raw.prepare(`SELECT id, project_id, swarm_id, owner_agent_id, kind, title, byte_length, sha256, created_at FROM agent_artifacts WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, rowid DESC`).all(...params) as SqlRow[];
    return rows.map(mapArtifactMetaRow);
  }
}
