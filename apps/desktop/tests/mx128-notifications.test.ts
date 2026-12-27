/**
 * @fileoverview Tests for MX-128 NotificationStore, NotificationService, IPC handlers,
 * and Electron window-manager unfocused OS notification gating.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { DaemonEventBus } from '../src/server/daemon/daemon-event-bus.ts';
import { NotificationStore } from '../src/server/registry/notifications-store.ts';
import { NotificationService } from '../src/server/notifications/notification-service.ts';
import { createNotificationsIpcHandlers } from '../src/server/ipc/notifications-handlers.ts';
import { createWindowManager } from '../src/main/window-manager.mjs';
import { shouldSuppressActiveChatNotification } from '../src/ui/components/shell/notification-center.js';

describe('MX-128 notification system', () => {
  it('NotificationStore handles CRUD, dedupe, and unread counts', () => {
    const db = new DatabaseSync(':memory:');
    const store = new NotificationStore(db);

    const n1 = store.create({
      topic: 'turn.failed',
      severity: 'error',
      title: 'Turn failed',
      body: 'Rate limit exceeded',
      nodeId: 'n1',
    });
    assert.equal(store.countUnread(), 1);
    assert.equal(store.list().length, 1);

    // Dedupe updates existing row instead of duplicating
    const d1 = store.create({
      topic: 'mcp.untrusted_workspace',
      severity: 'action',
      title: 'Workspace MCPs blocked',
      body: 'server-a',
      dedupeKey: 'mcp.untrusted:ws1',
    });
    const d2 = store.create({
      topic: 'mcp.untrusted_workspace',
      severity: 'action',
      title: 'Workspace MCPs blocked',
      body: 'server-b',
      dedupeKey: 'mcp.untrusted:ws1',
    });
    assert.equal(d1.id, d2.id);
    assert.equal(d2.body, 'server-b');
    assert.equal(store.list().length, 2);

    assert.equal(store.markRead(n1.id), true);
    assert.equal(store.countUnread(), 1);
    assert.equal(store.markAllRead(), 1);
    assert.equal(store.countUnread(), 0);

    assert.equal(store.dismiss(n1.id), true);
    assert.equal(store.list().length, 1);
    assert.equal(store.clearAll(), 2);
    assert.equal(store.list().length, 0);
    db.close();
  });

  it('NotificationService maps bus events to persisted notifications and emits notification.created', () => {
    const db = new DatabaseSync(':memory:');
    const store = new NotificationStore(db);
    const bus = new DaemonEventBus();
    const svc = new NotificationService({ store, eventBus: bus });
    const createdEvents: Array<{ topic: string; payload: Record<string, unknown> }> = [];
    bus.subscribe(['notification.created'], (e) => createdEvents.push(e as never));

    svc.start();
    bus.publish({ topic: 'turn.failed', source: 'test', workspaceId: 'ws-1', payload: { nodeId: 'node-1', title: 'Fix auth', error: 'Boom' } });
    bus.publish({ topic: 'mcp.untrusted_workspace', source: 'test', workspaceId: 'ws-1', payload: { serverId: 'git-mcp' } });
    bus.publish({ topic: 'finops.quota_alert', source: 'test', payload: { apiKeyId: 'k1', keyLabel: 'OpenAI', hardLimitReached: true } });
    bus.publish({ topic: 'automation.run.failed', source: 'test', workspaceId: 'ws-1', payload: { workflowId: 'wf-1', error: 'Timeout' } });
    bus.publish({ topic: 'swarm.escalated', source: 'test', workspaceId: 'ws-1', payload: { swarmId: 'sw-1', summary: 'Need input' } });
    bus.publish({ topic: 'swarm.updated', source: 'test', workspaceId: 'ws-1', payload: { swarmId: 'sw-2', status: 'RUNNING' } }); // ignored

    assert.equal(store.list().length, 5);
    assert.equal(createdEvents.length, 5);
    assert.equal(store.countUnread(), 5);
    svc.dispose();
    db.close();
  });

  it('NotificationService auto-dismisses approval.required when approval.resolved fires', () => {
    const db = new DatabaseSync(':memory:');
    const store = new NotificationStore(db);
    const bus = new DaemonEventBus();
    const svc = new NotificationService({ store, eventBus: bus });
    const updatedEvents: Array<{ payload: Record<string, unknown> }> = [];
    bus.subscribe(['notification.updated'], (e) => updatedEvents.push(e as never));

    svc.start();
    bus.publish({ topic: 'approval.required', source: 'tool-approval-broker', payload: { approvalId: 'appr-1', toolName: 'run_shell', nodeId: 'n1' } });
    assert.equal(store.countUnread(), 1);
    assert.equal(store.list().length, 1);

    bus.publish({ topic: 'approval.resolved', source: 'tool-approval-broker', payload: { approvalId: 'appr-1', approved: true } });
    assert.equal(store.countUnread(), 0);
    assert.equal(store.list().length, 0);
    assert.equal(updatedEvents.length, 1);
    assert.equal(updatedEvents[0]?.payload.dismissedEntityId, 'appr-1');
    svc.dispose();
    db.close();
  });

  it('NotificationService routes Quick Chat approval.required via conversationId when workspaceId is absent', () => {
    const db = new DatabaseSync(':memory:');
    const store = new NotificationStore(db);
    const bus = new DaemonEventBus();
    const svc = new NotificationService({ store, eventBus: bus });

    svc.start();
    bus.publish({
      topic: 'approval.required',
      source: 'tool-approval-broker',
      payload: { approvalId: 'appr-qc-1', toolName: 'run_shell', nodeId: 'qc-test-123' },
    });
    const list = store.list();
    assert.equal(list.length, 1);
    assert.equal(list[0]?.conversationId, 'qc-test-123');
    assert.equal(list[0]?.nodeId, undefined);
    assert.equal(list[0]?.navTarget?.conversationId, 'qc-test-123');
    assert.equal(list[0]?.navTarget?.nodeId, undefined);
    assert.equal(list[0]?.navTarget?.view, 'harness');
    svc.dispose();
    db.close();
  });

  it('notifications IPC handlers emit notification.updated and manage state', async () => {
    const db = new DatabaseSync(':memory:');
    const store = new NotificationStore(db);
    const bus = new DaemonEventBus();
    const updates: unknown[] = [];
    bus.subscribe(['notification.updated'], (e) => updates.push(e));
    const handlers = createNotificationsIpcHandlers({ store, eventBus: bus });

    const n = store.create({ topic: 'turn.failed', severity: 'error', title: 'Err', body: 'msg' });
    const listed = await handlers['notifications:list']({ limit: 10 });
    assert.equal(listed.unreadCount, 1);
    assert.equal(listed.notifications[0]?.id, n.id);

    const marked = await handlers['notifications:markRead']({ id: n.id });
    assert.equal(marked.ok, true);
    assert.equal(marked.unreadCount, 0);
    assert.equal(updates.length, 1);

    const cleared = await handlers['notifications:clear']({});
    assert.equal(cleared.deleted, 1);
    db.close();
  });

  it('window-manager shows OS notification only when unfocused and routes click IPC', async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const sent: Array<{ ch: string; payload: unknown }> = [];
    let focused = true;
    let shownCount = 0;
    let clickCb: (() => void) | null = null;
    let focusCalled = false;

    class FakeNotification {
      static isSupported() { return true; }
      constructor(_opts: unknown) {}
      on(ev: string, fn: () => void) { if (ev === 'click') clickCb = fn; }
      show() { shownCount += 1; }
    }

    class FakeWindow {
      id = 1;
      webContents = {
        send: (ch: string, payload: unknown) => sent.push({ ch, payload }),
        setWindowOpenHandler: () => {},
      };
      isDestroyed() { return false; }
      isFocused() { return focused; }
      isVisible() { return true; }
      isMinimized() { return false; }
      show() {}
      restore() {}
      focus() { focusCalled = true; }
      once() {}
      on() {}
      async loadURL() {}
    }

    const wm = createWindowManager({
      baseUrl: 'http://127.0.0.1:4173',
      preloadPath: '/tmp/preload.cjs',
      sessionToken: 'tok',
      electron: {
        BrowserWindow: FakeWindow,
        Notification: FakeNotification,
        ipcMain: { handle: (ch: string, fn: (...args: unknown[]) => unknown) => handlers.set(ch, fn) },
      },
    });
    wm.registerIpcHandlers();
    await wm.openWindow();

    assert.equal(handlers.get('window:isFocused')?.(), true);
    const suppressed = handlers.get('notification:show')?.({}, { id: 'n1', title: 'Hi', body: 'World' }) as { shown: boolean; reason: string };
    assert.equal(suppressed.shown, false);
    assert.equal(suppressed.reason, 'focused');
    assert.equal(shownCount, 0);

    focused = false;
    const shown = handlers.get('notification:show')?.({}, { id: 'n2', title: 'Alert', body: 'Click me', navTarget: { view: 'finops' } }) as { shown: boolean };
    assert.equal(shown.shown, true);
    assert.equal(shownCount, 1);

    clickCb?.();
    assert.equal(focusCalled, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.ch, 'notification:clicked');
    assert.deepEqual(sent[0]?.payload, { id: 'n2', navTarget: { view: 'finops' } });
  });

  it('suppresses chat-scoped notifications only when window is focused and user is viewing that chat (including split view)', () => {
    const baseState = {
      activeView: 'harness',
      workspaceId: 'ws-1',
      harnessTarget: { mode: 'project', nodeId: 'n1', workspaceId: 'ws-1' },
      visibleHarnessTargets: [
        { mode: 'project', nodeId: 'n1', workspaceId: 'ws-1' },
        { mode: 'quick_chat', conversationId: 'imp-2' },
      ],
    };

    for (const topic of ['turn.completed', 'turn.failed', 'subagent.failed', 'approval.required', 'file_lease.conflict']) {
      assert.equal(shouldSuppressActiveChatNotification({ topic, workspaceId: 'ws-1', nodeId: 'n1' }, { winFocused: true, state: baseState }), true, topic);
      assert.equal(shouldSuppressActiveChatNotification({ topic, workspaceId: 'ws-1', nodeId: 'n1' }, { winFocused: false, state: baseState }), false, `${topic} unfocused`);
    }
    // Split-view secondary quick chat pane is suppressed when window is focused
    assert.equal(shouldSuppressActiveChatNotification({ topic: 'turn.failed', conversationId: 'imp-2' }, { winFocused: true, state: baseState }), true);
    // Different chat, different workspace, or non-harness view -> NOT suppressed
    assert.equal(shouldSuppressActiveChatNotification({ topic: 'turn.completed', workspaceId: 'ws-1', nodeId: 'n-other' }, { winFocused: true, state: baseState }), false);
    assert.equal(shouldSuppressActiveChatNotification({ topic: 'turn.failed', workspaceId: 'ws-2', nodeId: 'n1' }, { winFocused: true, state: baseState }), false);
    assert.equal(shouldSuppressActiveChatNotification({ topic: 'turn.failed', workspaceId: 'ws-1', nodeId: 'n1' }, { winFocused: true, state: { ...baseState, activeView: 'dag' } }), false);
    // Non-chat global alerts -> NOT suppressed even inside active chat
    for (const topic of ['mcp.untrusted_workspace', 'finops.quota_alert', 'automation.run.failed']) {
      assert.equal(shouldSuppressActiveChatNotification({ topic, workspaceId: 'ws-1', nodeId: 'n1' }, { winFocused: true, state: baseState }), false, topic);
    }
  });
});
