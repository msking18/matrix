/**
 * @fileoverview Typed IPC handlers for the persistent Notification Center (MX-128).
 */
import type { NotificationsIpcChannelMap } from '../../ipc/notifications-contracts.ts';
import type { DaemonEventBus } from '../daemon/daemon-event-bus.ts';
import type { NotificationStore } from '../registry/notifications-store.ts';

type TypedHandlers = {
  [K in keyof NotificationsIpcChannelMap]: (req: NotificationsIpcChannelMap[K]['req']) => Promise<NotificationsIpcChannelMap[K]['res']>;
};

/** Creates IPC handlers backed by {@link NotificationStore} and publishes `notification.updated`. */
export function createNotificationsIpcHandlers(deps: {
  store: NotificationStore;
  eventBus?: DaemonEventBus;
}): TypedHandlers {
  const { store, eventBus } = deps;
  const emitUpdated = () => {
    const unreadCount = store.countUnread();
    eventBus?.publish({
      topic: 'notification.updated',
      source: 'notifications',
      payload: { unreadCount },
    });
    return unreadCount;
  };

  return {
    'notifications:list': async (req) => ({
      notifications: store.list({
        unreadOnly: req?.unreadOnly,
        limit: req?.limit,
        includeDismissed: req?.includeDismissed,
      }),
      unreadCount: store.countUnread(),
    }),
    'notifications:markRead': async (req) => {
      const ok = store.markRead(req.id);
      return { ok, unreadCount: emitUpdated() };
    },
    'notifications:markAllRead': async () => {
      const updated = store.markAllRead();
      return { ok: true, updated, unreadCount: emitUpdated() };
    },
    'notifications:dismiss': async (req) => {
      const ok = store.dismiss(req.id);
      return { ok, unreadCount: emitUpdated() };
    },
    'notifications:clear': async () => {
      const deleted = store.clearAll();
      return { ok: true, deleted, unreadCount: emitUpdated() };
    },
  };
}
