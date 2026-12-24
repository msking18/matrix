/**
 * @fileoverview Topic-to-PermissionScope mapping and workspace-aware event filtering
 * for external `/api/v1/events` SSE and WebSocket subscribers.
 */
import type { AuthPrincipal, PermissionScope } from '../../../../../packages/shared-types/src/index.ts';
import type { MatrixEvent } from '../daemon/daemon-event-bus.ts';
import { hasScope } from './api-auth.helper.ts';

/** Maps a `DaemonEventBus` topic name to the required read/resolve {@link PermissionScope}. */
export function requiredScopeForTopic(topic: string): PermissionScope {
  if (topic.startsWith('turn.')) return 'turns:read';
  if (topic.startsWith('task.')) return 'tasks:read';
  if (topic.startsWith('swarm.')) return 'swarms:read';
  if (topic.startsWith('approval.')) return 'approvals:resolve';
  if (topic.startsWith('finops.') || topic.startsWith('proxy.')) return 'finops:read';
  if (topic.startsWith('notification.')) return 'workspaces:read';
  return 'workspaces:read';
}

/** Returns `true` if `principal` is authorized to receive `event` under optional `filterWorkspaceId`. */
export function canReceiveEvent(
  principal: AuthPrincipal,
  event: MatrixEvent,
  filterWorkspaceId?: string,
): boolean {
  if (filterWorkspaceId && event.workspaceId !== filterWorkspaceId) return false;
  if (principal.kind === 'session') return true;
  const scope = requiredScopeForTopic(event.topic);
  return hasScope(principal, scope, event.workspaceId);
}

/** Matches a topic against wildcard patterns (`*`, `prefix.*`, or exact string). */
export function matchesEventTopics(topic: string, patterns: string[] | '*'): boolean {
  if (patterns === '*') return true;
  for (const pattern of patterns) {
    if (pattern === '*' || pattern === topic) return true;
    if (pattern.endsWith('.*') && topic.startsWith(pattern.slice(0, -1))) return true;
  }
  return false;
}
