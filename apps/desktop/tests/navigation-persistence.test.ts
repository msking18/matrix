/**
 * @fileoverview Tests for live chat pane preservation (`detach` / `restoreActiveTabs`),
 * shell navigation history stack, Chats rail badge, Return-to-Chat pill/popover, and shortcuts.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createChatTabsManager } from '../src/ui/components/shell/chat-tabs-manager.js';
import { createShellNavHistory } from '../src/ui/components/shell/shell-nav-history.js';
import { DEFAULT_SHORTCUTS, matchesShortcut, normalizeChord } from '../src/ui/components/core/keyboard-shortcuts.js';
import { renderGroupFrames } from '../src/ui/components/dag/dag-canvas-render.js';

type MockEl = {
  tagName: string; className: string; textContent: string; title: string; hidden: boolean; disabled: boolean;
  children: MockEl[]; parentNode: MockEl | null; dataset: Record<string, string>;
  attrs: Map<string, string>; listeners: Map<string, Array<(ev: unknown) => void>>;
  style: Record<string, string> & { setProperty: (k: string, v: string) => void };
  isConnected: boolean;
  classList: { add: (...c: string[]) => void; remove: (...c: string[]) => void; toggle: (c: string, force?: boolean) => boolean; contains: (c: string) => boolean };
  append: (...nodes: Array<MockEl | string | null | undefined>) => void;
  appendChild: (node: MockEl | string) => MockEl | string;
  replaceChildren: (...nodes: Array<MockEl | string | null | undefined>) => void;
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  addEventListener: (t: string, fn: (ev: unknown) => void) => void;
  removeEventListener: (t: string, fn: (ev: unknown) => void) => void;
  click: () => void;
  contains: (other: unknown) => boolean;
  querySelector: (sel: string) => MockEl | null;
  getBoundingClientRect: () => { top: number; bottom: number; left: number; right: number };
  remove: () => void; focus: () => void;
};

function installMockDom() {
  const prevDoc = globalThis.document;
  const prevWin = (globalThis as unknown as { window: unknown }).window;
  const winListeners = new Map<string, Array<(ev: unknown) => void>>();
  const classSet = (el: MockEl) => new Set((el.className || '').split(/\s+/).filter(Boolean));

  const mkEl = (tag: string): MockEl => {
    const style = { setProperty(k: string, v: string) { (style as Record<string, unknown>)[k] = v; } } as MockEl['style'];
    const el: MockEl = {
      tagName: tag.toUpperCase(), className: '', textContent: '', title: '', hidden: false, disabled: false,
      children: [], parentNode: null, dataset: {}, attrs: new Map(), listeners: new Map(), style,
      get isConnected() {
        for (let cur: MockEl | null = el; cur; cur = cur.parentNode) if (cur === rootEl || cur === bodyEl) return true;
        return false;
      },
      classList: {
        add(...cls) { const s = classSet(el); for (const c of cls) s.add(c); el.className = [...s].join(' '); },
        remove(...cls) { const s = classSet(el); for (const c of cls) s.delete(c); el.className = [...s].join(' '); },
        toggle(c, force) { const s = classSet(el); const next = force !== undefined ? force : !s.has(c); next ? s.add(c) : s.delete(c); el.className = [...s].join(' '); return next; },
        contains(c) { return classSet(el).has(c); },
      },
      append(...nodes) {
        for (const n of nodes) {
          if (n == null || n === false as unknown) continue;
          if (typeof n === 'string') { const t = mkEl('#text'); t.textContent = n; t.parentNode = el; el.children.push(t); }
          else if (n.tagName === '#FRAG') { for (const c of n.children) { c.parentNode = el; el.children.push(c); } }
          else { n.parentNode = el; el.children.push(n); }
        }
      },
      appendChild(n) { el.append(n); return n; },
      replaceChildren(...nodes) { for (const c of el.children) c.parentNode = null; el.children = []; el.append(...nodes); },
      setAttribute(k, v) { el.attrs.set(k, String(v)); if (k === 'class') el.className = String(v); },
      getAttribute(k) { return el.attrs.get(k) ?? null; },
      addEventListener(t, fn) { const arr = el.listeners.get(t) ?? []; arr.push(fn); el.listeners.set(t, arr); },
      removeEventListener(t, fn) { el.listeners.set(t, (el.listeners.get(t) ?? []).filter((f) => f !== fn)); },
      click() { for (const fn of el.listeners.get('click') ?? []) fn({ preventDefault() {}, stopPropagation() {} }); },
      contains(other) { return other === el || el.children.some((c) => c.contains(other)); },
      querySelector(sel) {
        const cls = sel.startsWith('.') ? sel.slice(1) : '';
        for (const c of el.children) { if (cls && c.classList.contains(cls)) return c; const hit = c.querySelector(sel); if (hit) return hit; }
        return null;
      },
      getBoundingClientRect: () => ({ top: 40, bottom: 66, left: 200, right: 320 }),
      remove() { if (el.parentNode) { el.parentNode.children = el.parentNode.children.filter((c) => c !== el); el.parentNode = null; } },
      focus() {},
    };
    return el;
  };

  const rootEl = mkEl('div');
  const bodyEl = mkEl('body');
  (globalThis as unknown as { document: unknown }).document = {
    body: bodyEl,
    createElement: (t: string) => mkEl(t),
    createElementNS: (_ns: string, t: string) => mkEl(t),
    createTextNode: (txt: string) => Object.assign(mkEl('#text'), { textContent: txt }),
    createDocumentFragment: () => mkEl('#frag'),
    getElementById: () => null,
    addEventListener: () => {}, removeEventListener: () => {},
  };
  (globalThis as unknown as { window: unknown }).window = {
    innerWidth: 1440, innerHeight: 900,
    addEventListener(t: string, fn: (ev: unknown) => void) { const arr = winListeners.get(t) ?? []; arr.push(fn); winListeners.set(t, arr); },
    removeEventListener(t: string, fn: (ev: unknown) => void) { winListeners.set(t, (winListeners.get(t) ?? []).filter((f) => f !== fn)); },
  };
  return { rootEl, mkEl, restore() { globalThis.document = prevDoc; (globalThis as unknown as { window: unknown }).window = prevWin; } };
}

describe('Navigation persistence & return-to-chat UX', () => {
  it('preserves live panes, split layout, and scroll callbacks across detach() and restoreActiveTabs()', async () => {
    const dom = installMockDom();
    try {
      const ctx = {
        state: {
          workspaceId: 'ws-1', workspaceDir: '/repo', workspaceName: 'Repo', activeView: 'harness',
          conversations: [{ id: 'n1', data: { label: 'Auth Fix' } }, { id: 'n2', data: { label: 'Tests' } }],
          quickChatConversations: [], openWorkspaces: [], visibleHarnessTargets: [],
        },
        invokeIpc: async () => ({}), switchView: async () => {}, showToast: () => {},
      };
      const mountCounts = new Map<string, number>();
      let cleanedUp = 0, detached = 0, attached = 0, tabsChanged = 0;

      const mgr = createChatTabsManager(dom.rootEl, {
        ctx,
        onTabsChanged: () => { tabsChanged += 1; },
        mountHarness: async (bodyEl, paneCtx) => {
          const id = paneCtx.state.harnessTarget.nodeId;
          mountCounts.set(id, (mountCounts.get(id) ?? 0) + 1);
          bodyEl.replaceChildren(Object.assign(dom.mkEl('div'), { className: `pane-marker-${id}` }));
          paneCtx.state.activeHarnessCleanup = () => { cleanedUp += 1; };
          paneCtx.state.onPaneDetach = () => { detached += 1; };
          paneCtx.state.onPaneAttach = () => { attached += 1; };
        },
      });

      await mgr.openTab({ workspaceId: 'ws-1', mode: 'project', nodeId: 'n1' });
      await mgr.openTab({ workspaceId: 'ws-1', mode: 'project', nodeId: 'n2' });
      await mgr.toggleSplit(true, 'ws-1');
      assert.equal(ctx.state.visibleHarnessTargets.length, 2);
      assert.equal(mountCounts.get('n1'), 1);
      assert.equal(mountCounts.get('n2'), 1);
      const changedBefore = tabsChanged;

      mgr.detach();
      assert.equal(cleanedUp, 0);
      assert.ok(detached >= 1);
      assert.equal(ctx.state.visibleHarnessTargets.length, 0);

      assert.equal(await mgr.restoreActiveTabs('ws-1'), true);
      assert.equal(mountCounts.get('n1'), 1);
      assert.equal(mountCounts.get('n2'), 1);
      assert.ok(attached >= 2);
      assert.equal(ctx.state.visibleHarnessTargets.length, 2);

      assert.equal(await mgr.selectTabByKey('ws-1', 'project:n1'), true);
      assert.equal(mgr.getOpenTabs('ws-1').primaryKey, 'project:n1');
      assert.ok(tabsChanged > changedBefore);

      mgr.clearProject('ws-1');
      assert.equal(cleanedUp, 2);
      mgr.dispose();
    } finally {
      dom.restore();
    }
  });

  it('tracks back/forward history, syncs Chats rail badge, and renders Return-to-Chat pill/dropdown', async () => {
    const dom = installMockDom();
    try {
      const state = { activeView: 'harness', workspaceId: 'ws-1', openWorkspaces: [], settings: {} };
      const els = {
        'nav-back-btn': dom.mkEl('button'), 'nav-forward-btn': dom.mkEl('button'),
        'chats-rail-btn': dom.mkEl('button'), 'chats-rail-badge': dom.mkEl('span'), 'return-chat-wrap': dom.mkEl('div'),
      };
      let tabs = [{ key: 'project:n1', mode: 'project', workspaceId: 'ws-1', title: 'Auth Fix' }];
      const calls: Array<{ tag: string; ht?: unknown }> = [];
      const nav = createShellNavHistory({
        state, els,
        chatTabs: { getOpenTabs: () => ({ tabs, activeTab: tabs[0] ?? null, primaryKey: tabs[0]?.key ?? null, split: false, secondaryTab: null }) },
        switchView: async (v) => { state.activeView = v; calls.push({ tag: `view:${v}` }); },
        openVaultTab: async (t) => { state.activeView = 'vault'; calls.push({ tag: `vault:${t}` }); },
        openChatsView: async () => { state.activeView = 'harness'; calls.push({ tag: 'chats' }); },
        selectChatTab: async (_ws, k, ht) => { state.activeView = 'harness'; calls.push({ tag: `tab:${k}`, ht }); },
        switchWorkspace: async () => {},
      });

      assert.equal(els['chats-rail-badge'].textContent, '1');
      assert.equal(els['chats-rail-badge'].hidden, false);
      assert.equal(els['return-chat-wrap'].hidden, true);

      nav.record({ view: 'harness', workspaceId: 'ws-1', tabKey: 'project:n1' });
      nav.record({ view: 'harness', workspaceId: 'ws-1', tabKey: 'project:n1' });
      assert.equal(nav.canGoBack(), false);

      state.activeView = 'vault';
      nav.record({ view: 'vault', vaultTab: 'mcp', workspaceId: 'ws-1' });
      nav.syncUi();
      assert.equal(nav.canGoBack(), true);
      assert.equal(els['return-chat-wrap'].hidden, false);
      const singlePill = els['return-chat-wrap'].querySelector('.mx-return-chat-pill');
      assert.ok(singlePill);
      assert.equal(singlePill.querySelector('.mx-return-chat-chev'), null);

      tabs = [
        { key: 'project:n1', mode: 'project', workspaceId: 'ws-1', title: 'Auth Fix' },
        { key: 'quick_chat:q1', mode: 'quick_chat', workspaceId: 'ws-1', title: 'Scratchpad' },
      ];
      state.activeView = 'settings';
      nav.record({ view: 'settings', workspaceId: 'ws-1' });
      nav.syncUi();
      assert.equal(els['chats-rail-badge'].textContent, '2');
      assert.ok(els['return-chat-wrap'].querySelector('.mx-return-chat-pill')?.querySelector('.mx-return-chat-chev'));

      await nav.goBack();
      assert.equal(calls.at(-1)?.tag, 'vault:mcp');
      assert.equal(nav.canGoForward(), true);
      await nav.goBack();
      assert.equal(calls.at(-1)?.tag, 'tab:project:n1');
      assert.deepEqual(calls.at(-1)?.ht, { mode: 'project', nodeId: 'n1' });
      await nav.goForward();
      assert.equal(calls.at(-1)?.tag, 'vault:mcp');

      nav.record({ view: 'finops', workspaceId: 'ws-1' });
      assert.equal(nav.canGoForward(), false);
      nav.dispose();
    } finally {
      dom.restore();
    }
  });

  it('normalizes and matches Alt+Left, Alt+Right, and Ctrl+Shift+C shortcuts', () => {
    assert.equal(normalizeChord('alt+left'), 'Alt+ArrowLeft');
    assert.equal(normalizeChord('alt+right'), 'Alt+ArrowRight');
    assert.equal(matchesShortcut({ key: 'ArrowLeft', altKey: true, ctrlKey: false, shiftKey: false }, DEFAULT_SHORTCUTS.navBack), true);
    assert.equal(matchesShortcut({ key: 'ArrowRight', altKey: true, ctrlKey: false, shiftKey: false }, DEFAULT_SHORTCUTS.navForward), true);
    assert.equal(matchesShortcut({ key: 'c', ctrlKey: true, shiftKey: true, altKey: false }, DEFAULT_SHORTCUTS.chats), true);
  });

  it('sizes DAG group frames from measured card heights without clipping', () => {
    const dom = installMockDom();
    try {
      const layer = dom.mkEl('div');
      const groups = [{ id: 'g1', name: 'mx-136', color: 'amber' }];
      const nodes = [{ id: 'n1', data: { groupId: 'g1' } }, { id: 'n2', data: { groupId: 'g1' } }];
      const posMap = new Map([['n1', { x: 0, y: 0 }], ['n2', { x: 300, y: 0 }]]);
      const sizeMap = new Map([['n1', { w: 288, h: 168 }], ['n2', { w: 288, h: 140 }]]);
      renderGroupFrames(layer, groups, nodes, posMap, () => {}, null, sizeMap);
      const frame = layer.querySelector('.dag-group-frame');
      assert.ok(frame);
      assert.equal(frame.style['--mx-grp-color'], 'var(--mx-grp-3)');
      assert.equal(frame.style.border, undefined);
      assert.equal(frame.style.boxShadow, undefined);
      assert.ok(parseFloat(frame.style.height) >= 168 + 38 + 24);
      const head = frame.querySelector('.dag-holster-head');
      assert.ok(head);
      assert.equal(head.style.border, undefined);
    } finally {
      dom.restore();
    }
  });
});
