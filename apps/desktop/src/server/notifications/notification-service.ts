/**
 * @fileoverview Server-side NotificationService bridging `DaemonEventBus` topics
 * into persistent `NotificationStore` entries and real-time `notification.*` SSE events (MX-128).
 */
import type { CreateNotificationInput } from '../../ipc/notifications-contracts.ts';
import type { DaemonEventBus, MatrixEvent } from '../daemon/daemon-event-bus.ts';
import type { NotificationStore } from '../registry/notifications-store.ts';

const WATCHED_TOPICS = [
  'turn.failed',
  'turn.completed',
  'approval.required',
  'approval.resolved',
  'file_lease.conflict',
  'file_lease.shell_collision',
  'mcp.untrusted_workspace',
  'mcp.status',
  'finops.quota_alert',
  'automation.run.failed',
  'swarm.escalated',
  'swarm.conflict',
  'swarm.updated',
  'subagent.failed',
];

function str(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

function mapEventToNotification(evt: MatrixEvent): CreateNotificationInput | null {
  const p = (evt.payload && typeof evt.payload === 'object' ? evt.payload : {}) as Record<string, unknown>;
  const wsId = evt.workspaceId ?? str(p.workspaceId);
  const nodeId = str(p.nodeId) ?? str(p.parentNodeId);
  const conversationId = p.mode === 'quick_chat'
    ? str(p.conversationId) ?? str(p.scopeKey)
    : (str(p.conversationId) ?? (!wsId && nodeId?.startsWith('qc-') ? nodeId : undefined));

  switch (evt.topic) {
    case 'turn.failed': {
      const errMsg = str(p.error) ?? 'A background turn failed.';
      const label = str(p.title) ?? (conversationId ? 'Quick Chat' : 'Conversation turn');
      return {
        topic: evt.topic,
        severity: 'error',
        title: `Turn failed: ${label}`,
        body: errMsg.slice(0, 300),
        workspaceId: wsId, nodeId, conversationId,
        entityId: str(p.turnId) ?? str(p.runId),
        navTarget: { workspaceId: wsId, nodeId, conversationId, view: conversationId ? 'harness' : 'dag' },
      };
    }
    case 'turn.completed': {
      const label = str(p.title) ?? (conversationId ? 'Quick Chat' : 'Background turn');
      return {
        topic: evt.topic,
        severity: 'info',
        title: `Turn completed: ${label}`,
        body: 'Response is ready to review.',
        workspaceId: wsId, nodeId, conversationId,
        entityId: str(p.turnId) ?? str(p.runId),
        navTarget: { workspaceId: wsId, nodeId, conversationId, view: conversationId ? 'harness' : 'dag' },
      };
    }
    case 'approval.required': {
      const toolName = str(p.toolName) ?? str(p.capability) ?? 'action';
      const navNodeId = conversationId ? undefined : nodeId;
      return {
        topic: evt.topic,
        severity: 'action',
        title: `Approval needed: ${toolName}`,
        body: str(p.summary) ?? str(p.reason) ?? 'An agent is waiting for your approval.',
        workspaceId: wsId, nodeId: navNodeId, conversationId,
        entityId: str(p.approvalId) ?? str(p.id),
        navTarget: { workspaceId: wsId, nodeId: navNodeId, conversationId, view: (conversationId || navNodeId) ? 'harness' : 'dag' },
      };
    }
    case 'file_lease.conflict':
    case 'file_lease.shell_collision': {
      const filePath = str(p.filePath) ?? str(p.path) ?? 'workspace file';
      return {
        topic: evt.topic,
        severity: 'warn',
        title: evt.topic === 'file_lease.conflict' ? 'File lease conflict' : 'Shell file collision',
        body: `Concurrent edit detected on ${filePath}.`,
        workspaceId: wsId, nodeId,
        navTarget: { workspaceId: wsId, nodeId, view: nodeId ? 'harness' : 'dag' },
      };
    }
    case 'mcp.untrusted_workspace': {
      const serverName = str(p.serverName) ?? str(p.serverId) ?? 'MCP server';
      return {
        topic: evt.topic,
        severity: 'action',
        title: 'Workspace MCPs blocked — trust required',
        body: `Mark this workspace as trusted to enable ${serverName} and workspace MCP tools.`,
        workspaceId: wsId,
        view: 'vault',
        entityId: str(p.serverId),
        dedupeKey: `mcp.untrusted:${wsId ?? 'default'}`,
        navTarget: { workspaceId: wsId, view: 'vault', tab: 'mcp' },
      };
    }
    case 'mcp.status': {
      const st = str(p.status);
      if (st !== 'error' && st !== 'auth_required') return null;
      const serverId = str(p.serverId) ?? str(p.name) ?? 'MCP server';
      return {
        topic: evt.topic,
        severity: st === 'auth_required' ? 'action' : 'warn',
        title: st === 'auth_required' ? `MCP sign-in required: ${serverId}` : `MCP error: ${serverId}`,
        body: str(p.lastError) ?? 'Open Vault & MCP to inspect diagnostics.',
        workspaceId: wsId,
        view: 'vault',
        entityId: serverId,
        dedupeKey: `mcp.status:${serverId}:${st}`,
        navTarget: { workspaceId: wsId, view: 'vault', tab: 'mcp' },
      };
    }
    case 'finops.quota_alert': {
      const isHard = Boolean(p.hardLimitReached);
      const keyLabel = str(p.keyLabel) ?? str(p.provider) ?? 'API key';
      const day = new Date().toISOString().slice(0, 10);
      return {
        topic: evt.topic,
        severity: isHard ? 'error' : 'warn',
        title: isHard ? `Quota limit reached: ${keyLabel}` : `Budget threshold alert: ${keyLabel}`,
        body: str(p.message) ?? (isHard ? 'Hard spending limit reached.' : 'Spending crossed alert threshold.'),
        view: 'finops',
        entityId: str(p.apiKeyId),
        dedupeKey: `finops.quota:${str(p.apiKeyId) ?? keyLabel}:${day}:${isHard ? 'hard' : 'soft'}`,
        navTarget: { view: 'finops' },
      };
    }
    case 'automation.run.failed': {
      const wf = str(p.workflowId) ?? str(p.scheduleId) ?? 'automation';
      return {
        topic: evt.topic,
        severity: 'error',
        title: `Automation failed: ${wf}`,
        body: str(p.error) ?? 'Scheduled workflow failed.',
        workspaceId: wsId,
        view: 'automations',
        entityId: str(p.runId),
        navTarget: { workspaceId: wsId, view: 'automations' },
      };
    }
    case 'swarm.escalated':
    case 'swarm.conflict':
    case 'swarm.updated': {
      if (evt.topic === 'swarm.updated' && str(p.status) !== 'FAILED') return null;
      const swarmId = str(p.swarmId) ?? str(p.id) ?? 'swarm';
      return {
        topic: evt.topic,
        severity: evt.topic === 'swarm.conflict' || str(p.status) === 'FAILED' ? 'error' : 'warn',
        title: evt.topic === 'swarm.conflict' ? 'Swarm merge conflict' : evt.topic === 'swarm.escalated' ? 'Swarm escalated' : 'Swarm failed',
        body: str(p.summary) ?? str(p.error) ?? `Swarm ${swarmId} needs attention.`,
        workspaceId: wsId,
        view: 'swarms',
        entityId: swarmId,
        navTarget: { workspaceId: wsId, view: 'swarms' },
      };
    }
    case 'subagent.failed': {
      const role = str(p.role) ?? 'sub-agent';
      return {
        topic: evt.topic,
        severity: 'error',
        title: `Sub-agent failed: ${role}`,
        body: str(p.error) ?? 'Sub-agent run terminated with an error.',
        workspaceId: wsId, nodeId,
        entityId: str(p.subagentId),
        navTarget: { workspaceId: wsId, nodeId, view: nodeId ? 'harness' : 'dag' },
      };
    }
    default:
      return null;
  }
}

/** Subscribes to `DaemonEventBus`, persists actionable notifications, and emits `notification.created`. */
export class NotificationService {
  readonly #store: NotificationStore;
  readonly #eventBus: DaemonEventBus;
  #unsub: (() => void) | null = null;

  constructor(deps: { store: NotificationStore; eventBus: DaemonEventBus }) {
    this.#store = deps.store;
    this.#eventBus = deps.eventBus;
  }

  /** Begins watching notification-worthy `DaemonEventBus` topics. */
  start(): void {
    if (this.#unsub) return;
    this.#unsub = this.#eventBus.subscribe(WATCHED_TOPICS, (evt) => {
      try {
        if (evt.topic === 'approval.resolved') {
          const p = (evt.payload && typeof evt.payload === 'object' ? evt.payload : {}) as Record<string, unknown>;
          const approvalId = str(p.approvalId) ?? str(p.id);
          if (approvalId && this.#store.dismissByEntity('approval.required', approvalId) > 0) {
            this.#eventBus.publish({
              topic: 'notification.updated',
              source: 'notifications',
              payload: { unreadCount: this.#store.countUnread(), dismissedEntityId: approvalId },
            });
          }
          return;
        }
        const mapped = mapEventToNotification(evt);
        if (!mapped) return;
        const record = this.#store.create(mapped);
        this.#eventBus.publish({
          topic: 'notification.created',
          source: 'notifications',
          ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
          payload: { notification: record, unreadCount: this.#store.countUnread() },
        });
      } catch (err) {
        console.error('[NotificationService] failed to process event:', evt.topic, err);
      }
    });
  }

  /** Detaches event bus subscription. */
  dispose(): void {
    this.#unsub?.();
    this.#unsub = null;
  }
}
