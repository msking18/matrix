/**
 * @fileoverview Selective-routing IPC mailbox and circuit-breaker service for swarm teams.
 */
import { DlpSecretFirewall } from '../../../../../packages/security-vault/src/index.ts';
import type { SwarmRepository, WorkspaceTasksRepository } from '../../../../../packages/storage/src/index.ts';
import type { DaemonEventBus } from '../daemon/daemon-event-bus.ts';
import { findPeerCandidates, resolveRecipientKeys, toIpcEnvelope } from './swarm-ipc-routing.helper.ts';
import type {
  SendSwarmIpcInput, SendSwarmIpcResult, SwarmIpcEnvelope, SwarmIpcMailboxDeps,
} from './swarm-ipc-types.ts';

export type { SendSwarmIpcInput, SendSwarmIpcResult, SwarmIpcEnvelope, SwarmIpcMailboxDeps };

const DEFAULT_MAX_PEER_ROUNDS = 5;

/** Mailbox router delivering targeted IPC envelopes with circuit breaker & DLP scrubbing. */
export class SwarmIpcMailbox {
  readonly #swarmRepo: SwarmRepository;
  readonly #tasksRepo: WorkspaceTasksRepository | null;
  readonly #eventBus: DaemonEventBus;
  readonly #firewall: DlpSecretFirewall;
  readonly #listeners = new Map<string, Set<(env: SwarmIpcEnvelope) => void>>();
  readonly #inboxes = new Map<string, SwarmIpcEnvelope[]>();

  constructor(
    depsOrRepo: SwarmIpcMailboxDeps | SwarmRepository,
    tasksRepo?: WorkspaceTasksRepository,
    eventBus?: DaemonEventBus,
    firewall?: DlpSecretFirewall,
  ) {
    if ('swarmRepo' in depsOrRepo) {
      this.#swarmRepo = depsOrRepo.swarmRepo;
      this.#tasksRepo = depsOrRepo.tasksRepo ?? null;
      this.#eventBus = depsOrRepo.eventBus;
      this.#firewall = depsOrRepo.firewall ?? new DlpSecretFirewall();
    } else {
      this.#swarmRepo = depsOrRepo;
      this.#tasksRepo = tasksRepo ?? null;
      this.#eventBus = eventBus!;
      this.#firewall = firewall ?? new DlpSecretFirewall();
    }
  }

  /** Registers a listener callback for a recipient key. Returns an unregister handle. */
  registerRecipient(recipientKey: string, onDeliver: (env: SwarmIpcEnvelope) => void): () => void {
    let set = this.#listeners.get(recipientKey);
    if (!set) {
      set = new Set();
      this.#listeners.set(recipientKey, set);
    }
    set.add(onDeliver);
    return () => {
      set?.delete(onDeliver);
      if (set && set.size === 0) this.#listeners.delete(recipientKey);
    };
  }

  /** Sends an IPC envelope, enforcing DLP, length caps, and peer round circuit breakers. */
  send(input: SendSwarmIpcInput): SendSwarmIpcResult {
    const scrubbed = this.#firewall.scrub(input.summary).sanitizedText;
    const summary = scrubbed.length > 600 ? scrubbed.slice(0, 600) : scrubbed;
    const taskId = input.taskId ?? (input.to.startsWith('task:') ? input.to.slice(5).trim() : null);

    const resolved = resolveRecipientKeys({
      to: input.to, taskId, projectId: input.projectId, swarmId: input.swarmId,
      fromAgentId: input.fromAgentId, tasksRepo: this.#tasksRepo, swarmRepo: this.#swarmRepo,
    });

    const isCoord = input.fromAgentId === 'coordinator' || input.fromName === 'coordinator' ||
      input.to === 'coordinator' || input.to.startsWith('coordinator');
    let roundNumber = 1;

    if (!isCoord && input.swarmId) {
      const candidates = findPeerCandidates(input.to, taskId, input.swarmId, input.fromAgentId, this.#swarmRepo, resolved);
      let maxCount = 0;
      for (const peer of candidates) {
        const count = this.#swarmRepo.countPeerRounds(input.swarmId, taskId, input.fromAgentId, peer);
        if (count > maxCount) maxCount = count;
      }
      roundNumber = maxCount + 1;
      const maxAllowed = input.maxPeerRounds ?? DEFAULT_MAX_PEER_ROUNDS;

      if (roundNumber > maxAllowed) {
        return this.#handleEscalation(input, summary, taskId, roundNumber, maxAllowed);
      }
    }

    const record = this.#swarmRepo.appendMessage({
      projectId: input.projectId, swarmId: input.swarmId ?? null, fromAgentId: input.fromAgentId,
      fromName: input.fromName, toTarget: input.to, taskId, kind: input.kind, summary,
      artifactIds: input.artifactIds ?? [], filePaths: input.filePaths ?? [], roundNumber, deliveredTo: resolved,
    });
    const envelope = toIpcEnvelope(record);

    this.#deliver(resolved, envelope);
    this.#publishMessageEvent(input.workspaceId, envelope);
    return { ok: true, escalated: false, message: envelope, deliveredTo: resolved };
  }

  getInbox(recipientKey: string, swarmId?: string): SwarmIpcEnvelope[] {
    const list = this.#inboxes.get(recipientKey) ?? [];
    return swarmId ? list.filter((e) => e.swarmId === swarmId) : [...list];
  }

  drainInbox(recipientKey: string): SwarmIpcEnvelope[] {
    const list = this.#inboxes.get(recipientKey) ?? [];
    this.#inboxes.set(recipientKey, []);
    return list;
  }

  listSwarmFeed(projectId: string, swarmId: string, limit?: number): SwarmIpcEnvelope[] {
    return this.#swarmRepo.listMessages({ projectId, swarmId, limit }).map(toIpcEnvelope);
  }

  #handleEscalation(
    input: SendSwarmIpcInput, summary: string, taskId: string | null, round: number, maxAllowed: number,
  ): SendSwarmIpcResult {
    const blockedRecord = this.#swarmRepo.appendMessage({
      projectId: input.projectId, swarmId: input.swarmId ?? null, fromAgentId: input.fromAgentId,
      fromName: input.fromName, toTarget: input.to, taskId, kind: input.kind, summary,
      artifactIds: input.artifactIds ?? [], filePaths: input.filePaths ?? [], roundNumber: round, deliveredTo: [],
    });
    const blockedEnv = toIpcEnvelope(blockedRecord);
    this.#publishMessageEvent(input.workspaceId, blockedEnv);

    const escSummary = `Peer round limit (${maxAllowed}) exceeded on task ${taskId ?? 'general'}. Escalating to coordinator.`;
    const escRecord = this.#swarmRepo.appendMessage({
      projectId: input.projectId, swarmId: input.swarmId ?? null, fromAgentId: input.fromAgentId,
      fromName: input.fromName, toTarget: 'coordinator', taskId, kind: 'blocker', summary: escSummary,
      artifactIds: input.artifactIds ?? [], filePaths: input.filePaths ?? [], roundNumber: round, deliveredTo: ['coordinator'],
    });
    const escEnv = toIpcEnvelope(escRecord);

    const coordKeys = ['coordinator'];
    if (input.swarmId) coordKeys.push(`swarm:${input.swarmId}:coordinator`);
    this.#deliver(coordKeys, escEnv);
    this.#publishMessageEvent(input.workspaceId, escEnv);

    this.#eventBus.publish({
      topic: 'swarm.escalated', source: 'swarm-ipc-mailbox', workspaceId: input.workspaceId,
      payload: {
        swarmId: input.swarmId, taskId, fromAgentId: input.fromAgentId, fromName: input.fromName,
        roundNumber: round, maxPeerRounds: maxAllowed, escalationMessageId: escRecord.id, originalMessageId: blockedRecord.id,
      },
    });

    return { ok: false, escalated: true, message: blockedEnv, deliveredTo: [], escalationMessage: escEnv };
  }

  #deliver(recipients: string[], envelope: SwarmIpcEnvelope): void {
    const invoked = new Set<(env: SwarmIpcEnvelope) => void>();
    for (const key of recipients) {
      let box = this.#inboxes.get(key);
      if (!box) { box = []; this.#inboxes.set(key, box); }
      box.push(envelope);

      const listeners = this.#listeners.get(key);
      if (listeners) {
        for (const l of listeners) {
          if (!invoked.has(l)) {
            invoked.add(l);
            try { l(envelope); } catch { /* isolate listener failures */ }
          }
        }
      }
    }
  }

  #publishMessageEvent(workspaceId: string | undefined, envelope: SwarmIpcEnvelope): void {
    this.#eventBus.publish({
      topic: 'swarm.message', source: 'swarm-ipc-mailbox', workspaceId,
      payload: {
        messageId: envelope.id, swarmId: envelope.swarmId, fromAgentId: envelope.fromAgentId,
        fromName: envelope.fromName, toTarget: envelope.toTarget, taskId: envelope.taskId,
        kind: envelope.kind, summary: envelope.summary, roundNumber: envelope.roundNumber,
      },
    });
  }
}
