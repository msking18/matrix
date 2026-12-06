/**
 * @fileoverview Helper for SubAgentManager: worktree provisioning/reconciliation,
 * lossless artifact persistence, and bidirectional Swarm IPC mailbox binding.
 */
import type { AgentMessageKind, ProvenanceRepository } from '../../../../../packages/storage/src/index.ts';
import type { SubAgentRunView } from '../../ipc/rules-subagent-contracts.ts';
import type { SwarmArtifactStore } from '../swarm/swarm-artifact-store.ts';
import type { SendSwarmIpcResult, SwarmIpcMailbox } from '../swarm/swarm-ipc-mailbox.ts';
import type { SwarmReconcileResult, SwarmWorkerWorktree, SwarmWorktreeCoordinator } from '../swarm/swarm-worktree-coordinator.ts';

/** Persists full lossless output/reasoning into SwarmArtifactStore. */
export function persistSubAgentArtifact(
  artifactStore: SwarmArtifactStore | undefined,
  projectId: string,
  run: SubAgentRunView,
  res?: Record<string, unknown>,
): string | undefined {
  if (!artifactStore) return undefined;
  const rawSummary = run.summary || (typeof res?.summary === 'string' ? res.summary : '') || '';
  const content = rawSummary
    ? (run.reasoningText ? `${rawSummary}\n\n### Reasoning\n${run.reasoningText}` : rawSummary)
    : (run.reasoningText || run.error || '(no output)');
  const artifact = artifactStore.save({
    projectId: projectId || 'default',
    swarmId: null,
    ownerAgentId: run.subagentId,
    kind: 'output',
    title: `Sub-agent (${run.role}) output: ${run.task.slice(0, 48)}`,
    content,
  });
  run.outputArtifactId = artifact.id;
  if (res) res.outputArtifactId = artifact.id;
  return artifact.id;
}

/** Registers running sub-agent with SwarmIpcMailbox under subagent:<id>. */
export function attachSubAgentMailbox(
  mailbox: SwarmIpcMailbox | undefined,
  run: SubAgentRunView,
  pendingInputs: string[],
): (() => void) | undefined {
  if (!mailbox) return undefined;
  return mailbox.registerRecipient(`subagent:${run.subagentId}`, (env) => {
    const artifacts = env.artifactIds?.length ? ` (artifacts: ${env.artifactIds.join(', ')})` : '';
    const files = env.filePaths?.length ? ` (files: ${env.filePaths.join(', ')})` : '';
    const text = `<turn_context>\n### Incoming IPC:\n- [${env.kind}] from ${env.fromName}: ${env.summary}${artifacts}${files}\n</turn_context>`;
    pendingInputs.push(text);
    run.messages.push({ role: 'user', content: text, createdAt: new Date().toISOString() });
  });
}

/** Sends a structured IPC envelope from a sub-agent back to coordinator or peer. */
export function sendSubAgentIpc(
  mailbox: SwarmIpcMailbox | undefined,
  run: SubAgentRunView,
  projectId: string,
  input: { to?: string; kind?: AgentMessageKind; summary: string; artifactIds?: string[]; filePaths?: string[]; maxPeerRounds?: number },
): SendSwarmIpcResult {
  if (!mailbox) throw new Error(`SwarmIpcMailbox is not configured for sub-agent "${run.subagentId}".`);
  return mailbox.send({
    projectId: projectId || 'default',
    fromAgentId: run.subagentId,
    fromName: run.role,
    to: input.to?.trim() || 'coordinator',
    kind: input.kind ?? 'status',
    summary: input.summary,
    artifactIds: input.artifactIds,
    filePaths: input.filePaths,
    maxPeerRounds: input.maxPeerRounds,
  });
}

/** Provisions an isolated worktree for sub-agent file edits. */
export async function provisionSubAgentWorktree(
  coordinator: SwarmWorktreeCoordinator | undefined,
  workspaceDir: string,
  run: SubAgentRunView,
): Promise<SwarmWorkerWorktree> {
  if (!coordinator) throw new Error('SwarmWorktreeCoordinator is required for worktree isolation.');
  const wt = await coordinator.provisionWorkerWorktree({
    workspaceDir,
    swarmId: 'subagent',
    workerId: run.subagentId,
    workerName: run.role,
  });
  run.isolation = 'worktree';
  run.worktreePath = wt.worktreePath;
  return wt;
}

/** Reconciles worktree changes back into the root workspace. */
export async function reconcileSubAgentWorktree(params: {
  coordinator: SwarmWorktreeCoordinator;
  workspaceDir: string;
  projectId: string;
  worktree: SwarmWorkerWorktree;
  provRepo?: ProvenanceRepository;
  stopScopedProcesses?: (worktreePath: string) => Promise<void> | void;
}): Promise<SwarmReconcileResult> {
  return params.coordinator.reconcileAndApply({
    workspaceDir: params.workspaceDir,
    projectId: params.projectId || 'default',
    swarmId: 'subagent',
    workers: [params.worktree],
    provRepo: params.provRepo,
    stopScopedProcesses: params.stopScopedProcesses,
  });
}
