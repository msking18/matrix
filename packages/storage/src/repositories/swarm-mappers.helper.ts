/**
 * @fileoverview Row mapping helpers and SQL definitions for SwarmRepository.
 */
import type {
  AgentArtifactKind, AgentArtifactRecord, AgentMessageKind, AgentMessageRecord,
  SwarmIsolationMode, SwarmSessionRecord, SwarmStatus, SwarmWorkerRecord, SwarmWorkerStatus,
} from './swarm-types.ts';

export interface SqlRow { [column: string]: unknown; }

export function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

export function mapSessionRow(r: SqlRow): SwarmSessionRecord {
  return {
    id: String(r.id), projectId: String(r.project_id),
    parentNodeId: r.parent_node_id ? String(r.parent_node_id) : null,
    title: String(r.title), description: String(r.description ?? ''),
    status: (r.status ?? 'RUNNING') as SwarmStatus,
    isolationMode: (r.isolation_mode ?? 'shared') as SwarmIsolationMode,
    budgetUsd: r.budget_usd !== null && r.budget_usd !== undefined ? Number(r.budget_usd) : null,
    budgetTokens: r.budget_tokens !== null && r.budget_tokens !== undefined ? Number(r.budget_tokens) : null,
    spentUsd: Number(r.spent_usd ?? 0), spentTokens: Number(r.spent_tokens ?? 0),
    maxConcurrentWorkers: Number(r.max_concurrent_workers ?? 4),
    contractLockJson: r.contract_lock_json ? String(r.contract_lock_json) : null,
    mergeReportJson: r.merge_report_json ? String(r.merge_report_json) : null,
    createdAt: String(r.created_at), updatedAt: String(r.updated_at),
    completedAt: r.completed_at ? String(r.completed_at) : null,
  };
}

export function mapWorkerRow(r: SqlRow): SwarmWorkerRecord {
  return {
    id: String(r.id), swarmId: String(r.swarm_id), name: String(r.name), role: String(r.role),
    status: (r.status ?? 'QUEUED') as SwarmWorkerStatus,
    isolationMode: (r.isolation_mode ?? 'shared') as SwarmIsolationMode,
    taskId: r.task_id ? String(r.task_id) : null, worktreePath: r.worktree_path ? String(r.worktree_path) : null,
    vcsBranch: r.vcs_branch ? String(r.vcs_branch) : null, baseRevisionId: r.base_revision_id ? String(r.base_revision_id) : null,
    editedFiles: safeJsonParse<string[]>(r.edited_files_json, []),
    totalTokens: Number(r.total_tokens ?? 0), costUsd: Number(r.cost_usd ?? 0),
    outputArtifactId: r.output_artifact_id ? String(r.output_artifact_id) : null,
    error: r.error ? String(r.error) : null,
    createdAt: String(r.created_at), updatedAt: String(r.updated_at),
    completedAt: r.completed_at ? String(r.completed_at) : null,
  };
}

export function mapMessageRow(r: SqlRow): AgentMessageRecord {
  return {
    id: String(r.id), projectId: String(r.project_id), swarmId: r.swarm_id ? String(r.swarm_id) : null,
    fromAgentId: String(r.from_agent_id), fromName: String(r.from_name), toTarget: String(r.to_target),
    taskId: r.task_id ? String(r.task_id) : null, kind: (r.kind ?? 'status') as AgentMessageKind,
    summary: String(r.summary ?? ''), artifactIds: safeJsonParse<string[]>(r.artifact_ids_json, []),
    filePaths: safeJsonParse<string[]>(r.file_paths_json, []), roundNumber: Number(r.round_number ?? 1),
    deliveredTo: safeJsonParse<string[]>(r.delivered_to_json, []), createdAt: String(r.created_at),
  };
}

export function mapArtifactRow(r: SqlRow): AgentArtifactRecord {
  return {
    id: String(r.id), projectId: String(r.project_id), swarmId: r.swarm_id ? String(r.swarm_id) : null,
    ownerAgentId: String(r.owner_agent_id), kind: (r.kind ?? 'output') as AgentArtifactKind,
    title: String(r.title ?? ''), content: String(r.content ?? ''),
    byteLength: Number(r.byte_length ?? 0), sha256: String(r.sha256 ?? ''), createdAt: String(r.created_at),
  };
}

export function mapArtifactMetaRow(r: SqlRow): Omit<AgentArtifactRecord, 'content'> {
  return {
    id: String(r.id), projectId: String(r.project_id), swarmId: r.swarm_id ? String(r.swarm_id) : null,
    ownerAgentId: String(r.owner_agent_id), kind: (r.kind ?? 'output') as AgentArtifactKind,
    title: String(r.title ?? ''), byteLength: Number(r.byte_length ?? 0), sha256: String(r.sha256 ?? ''),
    createdAt: String(r.created_at),
  };
}

export interface PeerMsgRow { from_agent_id: string; from_name: string; to_target: string; task_id: string | null; }

export function evaluatePeerRounds(workers: Array<{ id: string; name: string }>, allMsgs: PeerMsgRow[], taskId: string | null, agentA: string, agentB: string): number {
  const findAliases = (target: string) => {
    const norm = target.startsWith('@') ? target.slice(1) : target, set = new Set<string>([target, norm, `@${norm}`]);
    for (const w of workers) {
      const wNorm = w.name.startsWith('@') ? w.name.slice(1) : w.name;
      if (w.id === target || w.name === target || wNorm === norm) { set.add(w.id); set.add(w.name); set.add(wNorm); set.add(`@${wNorm}`); }
    }
    for (const m of allMsgs) {
      const mNorm = m.from_name.startsWith('@') ? m.from_name.slice(1) : m.from_name;
      if (m.from_agent_id === target || m.from_name === target || mNorm === norm) { set.add(m.from_agent_id); set.add(m.from_name); set.add(mNorm); set.add(`@${mNorm}`); }
    }
    return set;
  };
  const aliasesA = findAliases(agentA), aliasesB = findAliases(agentB);
  let count = 0;
  for (const r of allMsgs) {
    if (taskId !== null && r.task_id !== taskId) continue;
    if (taskId === null && r.task_id !== null) continue;
    const fromNorm = r.from_name.startsWith('@') ? r.from_name.slice(1) : r.from_name;
    const isFromA = aliasesA.has(r.from_agent_id) || aliasesA.has(r.from_name) || aliasesA.has(fromNorm);
    const isFromB = aliasesB.has(r.from_agent_id) || aliasesB.has(r.from_name) || aliasesB.has(fromNorm);
    const toNorm = r.to_target.startsWith('@') ? r.to_target.slice(1) : r.to_target;
    const isToA = aliasesA.has(r.to_target) || aliasesA.has(toNorm), isToB = aliasesB.has(r.to_target) || aliasesB.has(toNorm);
    const isToTask = taskId !== null && (r.to_target === `task:${taskId}` || r.to_target === taskId);
    if ((isFromA && (isToB || isToTask)) || (isFromB && (isToA || isToTask))) count++;
  }
  return count;
}
