/** @fileoverview Matrix v3 Notification Center bell, unread badge, popover, toasts & OS alert bridge (MX-128). */
import { h } from '../core/dom.js';
import { icon } from '../core/icon.js';
import { openMxPopover, showMxToast } from '../core/mx-overlays.js';

function formatRelative(iso) {
  const ts = Date.parse(iso || '');
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.round(diffHr / 24)}d ago`;
}

function toastKindFor(severity) {
  if (severity === 'error') return 'error';
  if (severity === 'warn') return 'warn';
  if (severity === 'action') return 'ok';
  return 'info';
}

const ACTIVE_CHAT_SUPPRESSED_TOPICS = new Set([
  'turn.completed',
  'turn.failed',
  'subagent.failed',
  'approval.required',
  'file_lease.conflict',
  'file_lease.shell_collision',
]);

/** Returns true when the user currently has the notification's chat open (including split-view panes). */
export function isViewingNotificationChat(notif, state) {
  if (!notif || state?.activeView !== 'harness') return false;
  const targets = [];
  if (Array.isArray(state.visibleHarnessTargets)) targets.push(...state.visibleHarnessTargets);
  if (state.harnessTarget) targets.push({ ...state.harnessTarget, workspaceId: state.harnessTarget.workspaceId || state.workspaceId || '' });
  return targets.some((t) => {
    if (!t) return false;
    if (notif.conversationId && t.mode === 'quick_chat' && t.conversationId === notif.conversationId) return true;
    const tWs = t.workspaceId || state.workspaceId || '';
    if (notif.nodeId && t.mode === 'project' && t.nodeId === notif.nodeId && (!notif.workspaceId || !tWs || notif.workspaceId === tWs)) return true;
    return false;
  });
}

/** Returns true when a chat-scoped notification should be suppressed because the user is actively viewing that chat. */
export function shouldSuppressActiveChatNotification(notif, { winFocused, state }) {
  return Boolean(winFocused && notif && ACTIVE_CHAT_SUPPRESSED_TOPICS.has(notif.topic) && isViewingNotificationChat(notif, state));
}

/** Navigates the app shell to the target associated with a notification. */
export async function navigateNotificationTarget(ctx, navTarget) {
  if (!navTarget || !ctx) return;
  if (navTarget.conversationId) {
    await ctx.openQuickChatHarness?.(navTarget.conversationId);
    return;
  }
  if (navTarget.workspaceId && navTarget.workspaceId !== ctx.state?.workspaceId) {
    await ctx.switchWorkspace?.(navTarget.workspaceId, { nodeId: navTarget.nodeId, view: navTarget.view });
    if (navTarget.view === 'vault' && navTarget.tab) await ctx.openVaultTab?.(navTarget.tab);
    return;
  }
  if (navTarget.nodeId) {
    await ctx.openNodeHarness?.(navTarget.nodeId);
    return;
  }
  if (navTarget.view === 'vault' && navTarget.tab) {
    await ctx.openVaultTab?.(navTarget.tab);
    return;
  }
  if (navTarget.view) await ctx.switchView?.(navTarget.view);
}

/** Mounts the Notification Center bell + unread badge and connects live SSE & OS notification events. */
export function mountNotificationCenter(anchorBtn, ctx) {
  if (!anchorBtn) return { refresh: async () => {}, handleEvent: () => {}, dispose: () => {} };

  const badge = anchorBtn.querySelector('.mx-notif-badge') || h('span', { className: 'mx-notif-badge', hidden: true });
  if (!badge.parentNode) anchorBtn.append(badge);

  let notifications = [];
  let unreadCount = 0;
  let filter = 'all';
  let closePop = null;
  let listHost = null;
  let unsubOsClick = null;

  const syncBadge = () => {
    badge.textContent = unreadCount > 99 ? '99+' : String(unreadCount);
    badge.hidden = unreadCount <= 0;
    anchorBtn.classList.toggle('has-unread', unreadCount > 0);
  };

  const openAndNavigate = async (notif) => {
    if (!notif) return;
    if (!notif.readAt && ctx?.invokeIpc) {
      try {
        const res = await ctx.invokeIpc('notifications:markRead', { id: notif.id });
        if (typeof res?.unreadCount === 'number') unreadCount = res.unreadCount;
        notif.readAt = new Date().toISOString();
        syncBadge();
      } catch { /* non-fatal */ }
    }
    closePop?.();
    closePop = null;
    await navigateNotificationTarget(ctx, notif.navTarget);
  };

  const renderList = () => {
    if (!listHost) return;
    const rows = filter === 'unread' ? notifications.filter((n) => !n.readAt) : notifications;
    if (!rows.length) {
      listHost.replaceChildren(h('div', { className: 'mx-notif-empty' }, filter === 'unread' ? 'No unread notifications.' : 'You are all caught up.'));
      return;
    }
    listHost.replaceChildren(...rows.map((n) => {
      const dismissBtn = h('button', {
        className: 'mx-notif-dismiss',
        type: 'button',
        title: 'Dismiss',
        'aria-label': 'Dismiss notification',
        onClick: async (ev) => {
          ev.stopPropagation();
          try {
            const res = await ctx.invokeIpc('notifications:dismiss', { id: n.id });
            notifications = notifications.filter((x) => x.id !== n.id);
            if (typeof res?.unreadCount === 'number') unreadCount = res.unreadCount;
            syncBadge();
            renderList();
          } catch { /* ignore */ }
        },
      }, icon('close', { size: 16 }));

      return h('div', {
        className: `mx-notif-item${n.readAt ? '' : ' is-unread'}`,
        dataset: { severity: n.severity || 'info' },
        onClick: () => { void openAndNavigate(n); },
      },
      h('span', { className: 'mx-notif-dot', 'aria-hidden': 'true' }),
      h('div', { className: 'mx-notif-item-body' },
        h('div', { className: 'mx-notif-item-title' }, n.title),
        n.body ? h('div', { className: 'mx-notif-item-text' }, n.body) : null,
        h('div', { className: 'mx-notif-item-time' }, formatRelative(n.createdAt)),
      ),
      dismissBtn);
    }));
  };

  const refresh = async () => {
    if (!ctx?.invokeIpc) return;
    try {
      const res = await ctx.invokeIpc('notifications:list', { limit: 60 });
      notifications = Array.isArray(res?.notifications) ? res.notifications : [];
      unreadCount = Number(res?.unreadCount ?? 0);
      syncBadge();
      renderList();
    } catch { /* ignore initial load error */ }
  };

  const openPopover = () => {
    if (closePop) { closePop(); closePop = null; return; }
    listHost = h('div', { className: 'mx-notif-list' });
    const allTab = h('button', { type: 'button', className: `mx-notif-tab${filter === 'all' ? ' is-active' : ''}`, onClick: () => { filter = 'all'; allTab.classList.add('is-active'); unreadTab.classList.remove('is-active'); renderList(); } }, 'All');
    const unreadTab = h('button', { type: 'button', className: `mx-notif-tab${filter === 'unread' ? ' is-active' : ''}`, onClick: () => { filter = 'unread'; unreadTab.classList.add('is-active'); allTab.classList.remove('is-active'); renderList(); } }, 'Unread');
    const markAllBtn = h('button', {
      type: 'button', className: 'mx-notif-tab',
      onClick: async () => {
        try {
          const res = await ctx.invokeIpc('notifications:markAllRead', {});
          const now = new Date().toISOString();
          for (const n of notifications) n.readAt = n.readAt || now;
          unreadCount = Number(res?.unreadCount ?? 0);
          syncBadge();
          renderList();
        } catch { /* ignore */ }
      },
    }, 'Mark all read');
    const clearBtn = h('button', {
      type: 'button', className: 'mx-notif-tab',
      onClick: async () => {
        try {
          const res = await ctx.invokeIpc('notifications:clear', {});
          notifications = [];
          unreadCount = Number(res?.unreadCount ?? 0);
          syncBadge();
          renderList();
        } catch { /* ignore */ }
      },
    }, 'Clear');

    const popEl = h('div', { className: 'mx-notif-popover', role: 'dialog', 'aria-label': 'Notifications' },
      h('div', { className: 'mx-notif-head' },
        h('span', { className: 'mx-notif-title' }, 'Notifications'),
        h('div', { className: 'mx-notif-controls' }, markAllBtn, clearBtn),
      ),
      h('div', { className: 'mx-notif-tabs' }, allTab, unreadTab),
      listHost,
    );
    renderList();
    closePop = openMxPopover(anchorBtn, popEl, { align: 'end', onClose: () => { closePop = null; listHost = null; } });
    void refresh();
  };

  const handleEvent = async (evt) => {
    const topic = evt?.topic;
    if (topic === 'notification.updated') {
      const dismissedEntityId = evt?.payload?.dismissedEntityId;
      if (dismissedEntityId) {
        notifications = notifications.filter((n) => n.entityId !== dismissedEntityId);
        if (typeof document !== 'undefined') {
          const toasts = document.querySelectorAll?.('.mx-toast[data-entity-id]') || [];
          for (const t of toasts) if (t.dataset?.entityId === dismissedEntityId) t.remove();
        }
        renderList();
      }
      if (typeof evt?.payload?.unreadCount === 'number') { unreadCount = evt.payload.unreadCount; syncBadge(); }
      if (closePop) void refresh();
      return;
    }
    if (topic !== 'notification.created') return;
    const notif = evt?.payload?.notification;
    if (!notif) return;

    const winFocused = typeof window !== 'undefined' && typeof window.matrixDesktop?.isWindowFocused === 'function'
      ? await window.matrixDesktop.isWindowFocused().catch(() => true)
      : (typeof document !== 'undefined' ? !document.hidden && (typeof document.hasFocus !== 'function' || document.hasFocus()) : true);

    if (shouldSuppressActiveChatNotification(notif, { winFocused, state: ctx?.state })) {
      void ctx?.invokeIpc?.('notifications:dismiss', { id: notif.id })?.catch?.(() => {});
      return;
    }

    notifications = [notif, ...notifications.filter((n) => n.id !== notif.id)].slice(0, 200);
    unreadCount = typeof evt?.payload?.unreadCount === 'number' ? evt.payload.unreadCount : unreadCount + 1;
    syncBadge();
    renderList();

    showMxToast(notif.title, {
      kind: toastKindFor(notif.severity),
      actionLabel: notif.navTarget ? 'Open' : undefined,
      onAction: notif.navTarget ? () => { void openAndNavigate(notif); } : undefined,
      entityId: notif.entityId || '',
    });

    if (!winFocused) {
      if (typeof window !== 'undefined' && typeof window.matrixDesktop?.showOsNotification === 'function') {
        void window.matrixDesktop.showOsNotification({
          id: notif.id,
          title: notif.title,
          body: notif.body,
          navTarget: notif.navTarget,
        }).catch(() => {});
      } else if (typeof Notification === 'function' && Notification.permission === 'granted') {
        try {
          const n = new Notification(notif.title, { body: notif.body || '' });
          n.onclick = () => { void openAndNavigate(notif); };
        } catch { /* ignore web notification failure */ }
      }
    }
  };

  anchorBtn.addEventListener('click', openPopover);
  if (typeof window !== 'undefined' && typeof window.matrixDesktop?.onNotificationClick === 'function') {
    unsubOsClick = window.matrixDesktop.onNotificationClick((payload) => {
      if (payload?.navTarget) void navigateNotificationTarget(ctx, payload.navTarget);
      else void refresh();
    });
  }
  void refresh();

  return {
    refresh,
    handleEvent,
    dispose: () => {
      anchorBtn.removeEventListener('click', openPopover);
      closePop?.();
      unsubOsClick?.();
    },
  };
}
