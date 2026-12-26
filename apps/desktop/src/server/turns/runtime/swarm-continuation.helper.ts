/**
 * @fileoverview Wakes the parent Coordinator turn when a swarm reaches a terminal state
 * (completed, conflict, failed) via `[SWARM_COMPLETION_ACK]` continuation turns.
 */
import type { ProviderId } from '../../../../../../packages/shared-types/src/index.ts';
import type { TurnsRepository } from '../../../../../../packages/storage/src/index.ts';
import type { DaemonEventBus } from '../../daemon/daemon-event-bus.ts';
import type { SwarmIpcMailbox } from '../../swarm/swarm-ipc-mailbox.ts';
import type { SwarmOrchestrator } from '../../swarm/swarm-orchestrator.ts';
import type { NodeContinuationQueue } from '../turn-continuation-queue.ts';

export interface SwarmContinuationWorkspace {
  workspaceId?: string;
  projectId: string;
  turnsRepo: TurnsRepository;
  dagRepo: { getNode(id: string): { activeProvider?: string | null; activeModelId?: string | null } | undefined | null };
  swarmOrchestrator?: Pick<SwarmOrchestrator, 'getSwarm'>;
  swarmMailbox?: Pick<SwarmIpcMailbox, 'getInbox'>;
}

export interface SubscribeSwarmContinuationsParams {
  ws: SwarmContinuationWorkspace;
  eventBus: Pick<DaemonEventBus, 'subscribe'>;
  queue: NodeContinuationQueue;
  createStore: (repo: TurnsRepository, meta: { projectId: string; nodeId: string }) => { createTurn(t: { role: 'system'; status: 'COMPLETED'; provider: ProviderId; modelId: string; content: string }): unknown };
  startTurn: (input: { mode: 'project'; workspaceId?: string; nodeId: string; prompt: string; provider: ProviderId; modelId: string; confidencePct: number }) => Promise<{ runId?: string }>;
  awaitRun: (runId: string) => Promise<void> | undefined;
  getActiveRunId: (scopeKey: string) => string | undefined;
}

/** Builds the `[SWARM_COMPLETION_ACK]` prompt summarising the swarm outcome and unread coordinator mail. */
export function buildSwarmAckPrompt(swarm: { session: { id: string; title?: string; status: string }; workers: Array<{ id: string; name: string; status: string; error?: string | null }> }, mail: Array<{ fromName: string; kind: string; summary: string }>, trigger: string): string {
  const workers = swarm.workers.map((w) => `- ${w.name} (${w.id}): ${w.status}${w.error ? ` — ${w.error}` : ''}`).join('\n');
  const inbox = mail.length ? `\n\nUnread messages for you:\n${mail.map((m) => `- [${m.kind}] ${m.fromName}: ${m.summary}`).join('\n')}` : '';
  return `[SWARM_COMPLETION_ACK] Swarm "${swarm.session.title ?? swarm.session.id}" (${swarm.session.id}) reached ${swarm.session.status} (${trigger}).\n\nWorkers:\n${workers}${inbox}\n\nReview worker outputs (read_agent_output / read_artifact), resolve conflicts (resolve_swarm_conflict) if needed, then continue or finish.`;
}

/** Subscribes to swarm terminal events and enqueues a continuation turn per swarm (deduplicated). Returns an unsubscribe handle. */
export function subscribeSwarmContinuations(p: SubscribeSwarmContinuationsParams): () => void {
  const seen = new Set<string>();
  return p.eventBus.subscribe(['swarm.completed', 'swarm.conflict', 'swarm.updated'], (evt) => {
    const payload = evt.payload as { swarmId?: string; status?: string; workerId?: string };
    const swarmId = payload.swarmId;
    if (!swarmId || seen.has(swarmId)) return;
    const terminal = evt.topic === 'swarm.completed' || evt.topic === 'swarm.conflict' || (evt.topic === 'swarm.updated' && !payload.workerId && payload.status === 'FAILED');
    if (!terminal) return;
    const evtWs = (evt as { workspaceId?: string }).workspaceId;
    if (evtWs && p.ws.workspaceId && evtWs !== p.ws.workspaceId) return;
    const swarm = p.ws.swarmOrchestrator?.getSwarm(swarmId) as { session: { id: string; title?: string; status: string; projectId: string; parentNodeId?: string | null }; workers: Array<{ id: string; name: string; status: string; error?: string | null }> } | null | undefined;
    const nodeId = swarm?.session.parentNodeId;
    if (!swarm || !nodeId || swarm.session.projectId !== p.ws.projectId) return;
    seen.add(swarmId);
    p.queue.enqueue(nodeId, async () => {
      const scopeKey = `project:${p.ws.workspaceId || p.ws.projectId}:${nodeId}`;
      let active = p.getActiveRunId(scopeKey);
      while (active) {
        const pending = p.awaitRun(active);
        if (!pending) break;
        await pending;
        const next = p.getActiveRunId(scopeKey);
        if (!next || next === active) break;
        active = next;
      }
      const mail = [...(p.ws.swarmMailbox?.getInbox('coordinator', swarmId) ?? []), ...(p.ws.swarmMailbox?.getInbox(nodeId, swarmId) ?? [])]
        .map((m) => ({ fromName: m.fromName, kind: String(m.kind), summary: m.summary }));
      const node = p.ws.dagRepo.getNode(nodeId);
      const provider = (node?.activeProvider || 'gemini') as ProviderId, modelId = node?.activeModelId || 'gemini-2.5-pro';
      p.createStore(p.ws.turnsRepo, { projectId: p.ws.projectId, nodeId }).createTurn({ role: 'system', status: 'COMPLETED', provider, modelId, content: `Swarm \`${swarmId}\` reached **${swarm.session.status}**. Waking coordinator.` });
      const started = await p.startTurn({ mode: 'project', ...(p.ws.workspaceId ? { workspaceId: p.ws.workspaceId } : {}), nodeId, prompt: buildSwarmAckPrompt(swarm, mail, evt.topic), provider, modelId, confidencePct: 100 });
      if (started.runId) await p.awaitRun(started.runId);
    });
  });
}
