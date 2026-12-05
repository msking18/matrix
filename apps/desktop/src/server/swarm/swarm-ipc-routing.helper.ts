/**
 * @fileoverview Routing and envelope resolution helpers for SwarmIpcMailbox.
 */
import type {
  AgentMessageRecord, SwarmRepository, WorkspaceTasksRepository,
} from '../../../../../packages/storage/src/index.ts';
import type { SwarmIpcEnvelope } from './swarm-ipc-types.ts';

export interface ResolveRecipientsInput {
  to: string;
  taskId?: string | null;
  projectId: string;
  swarmId?: string | null;
  fromAgentId: string;
  tasksRepo?: WorkspaceTasksRepository | null;
  swarmRepo: SwarmRepository;
}

/** Converts an AgentMessageRecord from persistence to a public SwarmIpcEnvelope. */
export function toIpcEnvelope(record: AgentMessageRecord): SwarmIpcEnvelope {
  return {
    id: record.id,
    swarmId: record.swarmId,
    fromAgentId: record.fromAgentId,
    fromName: record.fromName,
    toTarget: record.toTarget,
    taskId: record.taskId,
    kind: record.kind,
    summary: record.summary,
    artifactIds: record.artifactIds ?? [],
    filePaths: record.filePaths ?? [],
    roundNumber: record.roundNumber ?? 1,
    createdAt: record.createdAt,
  };
}

/** Resolves recipient keys for direct, coordinator, subagent, or task channels. */
export function resolveRecipientKeys(input: ResolveRecipientsInput): string[] {
  const { to, projectId, swarmId, fromAgentId, tasksRepo, swarmRepo } = input;
  const taskId = input.taskId ?? (to.startsWith('task:') ? to.slice(5).trim() : null);

  if (to === 'coordinator' || to.startsWith('coordinator')) {
    const list = ['coordinator'];
    if (swarmId) list.push(`swarm:${swarmId}:coordinator`);
    return list;
  }

  if (to.startsWith('subagent:')) {
    return [to];
  }

  const workers = swarmId ? swarmRepo.listWorkers(swarmId) : [];
  const results = new Set<string>();

  if (to.startsWith('task:') && taskId) {
    const ownerIds = new Set<string>();
    if (tasksRepo) {
      const allTasks = tasksRepo.listTasks({ projectId });
      for (const t of allTasks) {
        if (t.id === taskId && t.ownerId && t.ownerId !== fromAgentId) {
          ownerIds.add(t.ownerId);
        }
        if (t.blockedBy?.includes(taskId) && t.ownerId && t.ownerId !== fromAgentId) {
          ownerIds.add(t.ownerId);
        }
      }
    }
    for (const ownerId of ownerIds) {
      results.add(ownerId);
      const matched = workers.find((w) => w.id === ownerId || w.name === ownerId || `@${w.name}` === ownerId);
      if (matched) {
        results.add(matched.id);
        results.add(matched.name);
        results.add(`@${matched.name}`);
      }
    }
    for (const w of workers) {
      if (w.taskId === taskId && w.id !== fromAgentId && `@${w.name}` !== fromAgentId) {
        results.add(w.id);
        results.add(w.name);
        results.add(`@${w.name}`);
      }
    }
    return Array.from(results);
  }

  results.add(to);
  const clean = to.startsWith('@') ? to.slice(1) : to;
  const matched = workers.find((w) => w.id === to || w.name === to || w.name === clean);
  if (matched) {
    results.add(matched.id);
    results.add(matched.name);
    results.add(`@${matched.name}`);
  }
  return Array.from(results);
}

/** Identifies candidate peer worker keys on a task for round counting. */
export function findPeerCandidates(
  to: string,
  taskId: string | null,
  swarmId: string,
  fromAgentId: string,
  swarmRepo: SwarmRepository,
  resolved: string[],
): string[] {
  if (to.startsWith('@') || !to.startsWith('task:')) return [to];
  const filtered = resolved.filter((k) => k !== fromAgentId && !k.startsWith('task:'));
  if (filtered.length > 0) return filtered;
  const workers = swarmRepo.listWorkers(swarmId);
  return workers
    .filter((w) => w.taskId === taskId && w.id !== fromAgentId)
    .map((w) => `@${w.name}`);
}
