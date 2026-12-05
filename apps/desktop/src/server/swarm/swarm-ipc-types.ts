/**
 * @fileoverview Type definitions for the Swarm IPC mailbox and envelopes.
 */
import type { DlpSecretFirewall } from '../../../../../packages/security-vault/src/index.ts';
import type {
  AgentMessageKind, SwarmRepository, WorkspaceTasksRepository,
} from '../../../../../packages/storage/src/index.ts';
import type { DaemonEventBus } from '../daemon/daemon-event-bus.ts';

export interface SwarmIpcEnvelope {
  id: string;
  swarmId: string | null;
  fromAgentId: string;
  fromName: string;
  toTarget: string;
  taskId: string | null;
  kind: AgentMessageKind;
  summary: string;
  artifactIds: string[];
  filePaths: string[];
  roundNumber: number;
  createdAt: string;
}

export interface SendSwarmIpcInput {
  projectId: string;
  workspaceId?: string;
  swarmId?: string | null;
  fromAgentId: string;
  fromName: string;
  to: string;
  taskId?: string | null;
  kind: AgentMessageKind;
  summary: string;
  artifactIds?: string[];
  filePaths?: string[];
  maxPeerRounds?: number;
}

export interface SendSwarmIpcResult {
  ok: boolean;
  escalated?: boolean;
  message: SwarmIpcEnvelope;
  deliveredTo: string[];
  escalationMessage?: SwarmIpcEnvelope;
}

export interface SwarmIpcMailboxDeps {
  swarmRepo: SwarmRepository;
  tasksRepo?: WorkspaceTasksRepository | null;
  eventBus: DaemonEventBus;
  firewall?: DlpSecretFirewall;
}
