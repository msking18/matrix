/**
 * @fileoverview IPC contracts and types for the Matrix in-built Notification System (MX-128).
 */

/** Severity levels controlling badge styling, toast behavior, and OS notification alerts. */
export type NotificationSeverity = 'info' | 'warn' | 'error' | 'action';

/** Navigation destination invoked when a user clicks a notification card, toast, or OS alert. */
export interface NotificationNavTarget {
  workspaceId?: string;
  nodeId?: string;
  conversationId?: string;
  view?: string;
  tab?: string;
  entityId?: string;
}

/** Persistent notification record stored in `~/.matrix/global.db`. */
export interface MatrixNotificationRecord {
  id: string;
  topic: string;
  severity: NotificationSeverity;
  title: string;
  body: string;
  workspaceId?: string;
  nodeId?: string;
  conversationId?: string;
  view?: string;
  entityId?: string;
  navTarget?: NotificationNavTarget;
  dedupeKey?: string;
  readAt?: string;
  dismissedAt?: string;
  createdAt: string;
}

/** Input payload for persisting a new notification. */
export interface CreateNotificationInput {
  topic: string;
  severity: NotificationSeverity;
  title: string;
  body: string;
  workspaceId?: string;
  nodeId?: string;
  conversationId?: string;
  view?: string;
  entityId?: string;
  navTarget?: NotificationNavTarget;
  dedupeKey?: string;
}

/** Typed IPC channel map for notification management. */
export interface NotificationsIpcChannelMap {
  'notifications:list': {
    req: { unreadOnly?: boolean; limit?: number; includeDismissed?: boolean } | undefined;
    res: { notifications: MatrixNotificationRecord[]; unreadCount: number };
  };
  'notifications:markRead': {
    req: { id: string };
    res: { ok: boolean; unreadCount: number };
  };
  'notifications:markAllRead': {
    req: Record<string, never> | undefined;
    res: { ok: boolean; updated: number; unreadCount: number };
  };
  'notifications:dismiss': {
    req: { id: string };
    res: { ok: boolean; unreadCount: number };
  };
  'notifications:clear': {
    req: Record<string, never> | undefined;
    res: { ok: boolean; deleted: number; unreadCount: number };
  };
}
