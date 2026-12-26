/**
 * @fileoverview TDD tests for Phase 3 Task 6: Inspector Tasks tab (`renderInspectorTasksTab`),
 * `buildHarnessSideDrawer` Tasks tab + badge, and live `task.updated` cross-window sync.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const tick = () => new Promise((r) => setTimeout(r, 5));

function installMockEnv() {
  const mkNode = (tag: string): any => {
    const cls = new Set<string>(), ls = new Map<string, Set<Function>>();
    const el: any = {
      tagName: tag.toUpperCase(), style: {}, dataset: {}, attributes: new Map<string, string>(),
      children: [], value: '', checked: false, disabled: false, hidden: false, open: false, scrollTop: 0, scrollHeight: 0,
      setAttribute(k: string, v: string) { el.attributes.set(k, String(v)); if (k === 'class') el.className = v; if (k.startsWith('data-')) el.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v); },
      getAttribute(k: string) { return el.attributes.get(k) ?? null; },
      addEventListener(t: string, fn: Function) { if (!ls.has(t)) ls.set(t, new Set()); ls.get(t)!.add(fn); },
      removeEventListener(t: string, fn: Function) { ls.get(t)?.delete(fn); },
      dispatchEvent(ev: any) { for (const fn of ls.get(ev.type) ?? []) fn({ target: el, preventDefault() {}, stopPropagation() {}, ...ev }); },
      click() { if (!el.disabled) el.dispatchEvent({ type: 'click' }); },
      append(...ns: any[]) { for (const n of ns) if (n != null) el.children.push(typeof n === 'string' ? { nodeType: 3, textContent: n } : n); },
      appendChild(n: any) { el.append(n); return n; },
      replaceChildren(...ns: any[]) { el.children = []; el.append(...ns); },
      remove() {}, focus() {}, blur() {}, getBoundingClientRect() { return { width: 320, height: 480 }; },
      matches(sel: string): boolean {
        if (sel.startsWith('.')) return cls.has(sel.slice(1));
        const m = sel.match(/^\[([^=\]]+)="([^"]*)"\]$/);
        if (m) return el.getAttribute(m[1]) === m[2];
        return el.tagName.toLowerCase() === sel.toLowerCase();
      },
      querySelectorAll(sel: string): any[] {
        const out: any[] = [];
        const walk = (n: any) => { if (n.matches?.(sel)) out.push(n); for (const c of n.children || []) walk(c); };
        walk(el);
        return out;
      },
      querySelector(sel: string) { return el.querySelectorAll(sel)[0] ?? null; },
      get className() { return [...cls].join(' '); },
      set className(v: string) { cls.clear(); for (const c of String(v || '').split(/\s+/).filter(Boolean)) cls.add(c); },
      classList: {
        add(...cs: string[]) { cs.forEach((c) => cls.add(c)); },
        remove(...cs: string[]) { cs.forEach((c) => cls.delete(c)); },
        toggle(c: string, f?: boolean) { const on = f === undefined ? !cls.has(c) : Boolean(f); if (on) cls.add(c); else cls.delete(c); return on; },
        contains(c: string) { return cls.has(c); },
      },
      get options() { return el.children; },
      get textContent(): string { return (el._txt ?? '') + el.children.map((c: any) => c.textContent || '').join(''); },
      set textContent(v: string) { el._txt = String(v ?? ''); el.children = []; },
    };
    return el;
  };
  const winLs = new Map<string, Set<Function>>(), streams: any[] = [];
  class MockEventSource {
    url: string; closed = false; listeners = new Map<string, Set<Function>>(); onmessage: Function | null = null;
    constructor(url: string) { this.url = url; streams.push(this); }
    addEventListener(t: string, fn: Function) { if (!this.listeners.has(t)) this.listeners.set(t, new Set()); this.listeners.get(t)!.add(fn); }
    emit(topic: string, data: unknown) { const msg = { data: JSON.stringify(data) }; for (const fn of this.listeners.get(topic) ?? []) fn(msg); }
    close() { this.closed = true; }
  }
  const prev = { doc: globalThis.document, win: (globalThis as any).window, es: (globalThis as any).EventSource };
  (globalThis as any).document = { createElement: (t: string) => mkNode(t), createTextNode: (t: string) => ({ nodeType: 3, textContent: t }), getElementById: () => null };
  (globalThis as any).window = {
    innerWidth: 1440,
    addEventListener(t: string, fn: Function) { if (!winLs.has(t)) winLs.set(t, new Set()); winLs.get(t)!.add(fn); },
    removeEventListener(t: string, fn: Function) { winLs.get(t)?.delete(fn); },
    dispatchEvent(ev: any) { for (const fn of winLs.get(ev.type) ?? []) fn(ev); },
  };
  (globalThis as any).EventSource = MockEventSource;
  return { mkNode, streams, restore() { globalThis.document = prev.doc; (globalThis as any).window = prev.win; (globalThis as any).EventSource = prev.es; } };
}

test('buildHarnessSideDrawer Tasks tab supports scope, filters, dependencies, owner badges, mutations, and chat jump', async () => {
  const env = installMockEnv();
  try {
    const { buildHarnessSideDrawer } = await import('../src/ui/components/inspector/harness-side-drawer.js');
    const calls: Array<{ ch: string; payload: any }> = [];
    const jumped: string[] = [];
    let mutated = 0;
    let tasks = [
      { id: 't1', nodeId: 'node-1', title: 'Write API', status: 'pending', ownerKind: 'node', blockedBy: [], isReady: true, sortOrder: 0 },
      { id: 't2', nodeId: 'node-1', title: 'Wire UI', status: 'blocked', ownerKind: 'subagent', ownerId: 'sub-1', blockedBy: ['t1'], isReady: false, sortOrder: 1 },
      { id: 't3', nodeId: 'node-2', title: 'Other chat task', status: 'in_progress', ownerKind: 'user', blockedBy: [], isReady: false, sortOrder: 0 },
      { id: 't4', nodeId: 'node-1', title: 'Old done task', status: 'completed', ownerKind: 'node', blockedBy: [], isReady: false, sortOrder: 2 },
    ];
    const ctx = {
      state: { workspaceId: 'ws-1' }, showToast: () => {}, openNodeHarness: (nid: string) => { jumped.push(nid); },
      invokeIpc: async (ch: string, payload: any) => {
        calls.push({ ch, payload });
        if (ch === 'agentTasks:list') {
          let out = payload.scope === 'workspace' ? tasks : tasks.filter((t) => t.nodeId === payload.nodeId);
          return { tasks: payload.status ? out.filter((t) => t.status === payload.status) : out };
        }
        if (ch === 'agentTasks:update') { tasks = tasks.map((t) => (t.id === payload.taskId ? { ...t, ...(payload.status ? { status: payload.status } : {}) } : t)); return { task: tasks.find((t) => t.id === payload.taskId), tasks }; }
        if (ch === 'agentTasks:delete') { tasks = tasks.filter((t) => t.id !== payload.taskId); return { deleted: true, taskId: payload.taskId, tasks }; }
        return {};
      },
    };

    const drawer = buildHarnessSideDrawer({ node: { id: 'node-1', data: { label: 'Chat 1' } }, handoffMd: '', ctx, onTaskMutated: () => { mutated += 1; } });
    await tick();

    const badge = drawer.el.querySelector('[data-badge="tasks"]')!;
    assert.equal(badge.textContent, '2');
    assert.equal(badge.style.display, 'inline-flex');

    drawer.el.querySelector('[data-tab="tasks"]')!.click();
    await tick();

    assert.equal(calls.some((c) => c.ch === 'agentTasks:list' && c.payload.scope === 'node'), true);
    const rowsNode = drawer.el.querySelectorAll('.inspector-task-row');
    assert.equal(rowsNode.length, 3);
    assert.match(rowsNode[0].textContent, /Ready/);
    assert.match(rowsNode[0].textContent, /node/);
    assert.match(rowsNode[1].textContent, /Blocked by 1/);
    assert.match(rowsNode[1].textContent, /subagent/);
    assert.equal(rowsNode[0].querySelector('[data-action="jump-chat"]'), null);

    drawer.el.querySelector('[data-scope="workspace"]')!.click();
    await tick();
    assert.equal(calls.some((c) => c.ch === 'agentTasks:list' && c.payload.scope === 'workspace'), true);
    const rowsWs = drawer.el.querySelectorAll('.inspector-task-row');
    assert.equal(rowsWs.length, 4);
    const jumpBtn = rowsWs[2].querySelector('[data-action="jump-chat"]')!;
    assert.ok(jumpBtn);
    jumpBtn.click();
    assert.deepEqual(jumped, ['node-2']);

    drawer.el.querySelector('[data-status="completed"]')!.click();
    await tick();
    assert.equal(calls.some((c) => c.ch === 'agentTasks:list' && c.payload.scope === 'workspace' && c.payload.status === 'completed'), true);
    assert.equal(drawer.el.querySelectorAll('.inspector-task-row').length, 1);

    drawer.el.querySelector('[data-status="all"]')!.click();
    await tick();
    drawer.el.querySelectorAll('.inspector-task-row')[0].querySelector('[data-action="toggle-status"]')!.click();
    await tick();
    assert.equal(calls.some((c) => c.ch === 'agentTasks:update' && c.payload.taskId === 't1'), true);
    assert.equal(mutated >= 1, true);

    drawer.el.querySelectorAll('.inspector-task-row')[0].querySelector('[data-action="delete"]')!.click();
    await tick();
    assert.equal(calls.some((c) => c.ch === 'agentTasks:delete' && c.payload.taskId === 't1'), true);
  } finally { env.restore(); }
});

test('live task.updated daemon event refreshes both taskBar and drawer without reload', async () => {
  const env = installMockEnv();
  try {
    const { mountNodeHarnessView } = await import('../src/ui/views/node-harness.view.js');
    let tasks = [{ id: 't1', nodeId: 'node-1', title: 'Init task', status: 'pending', ownerKind: 'node', blockedBy: [], isReady: true, sortOrder: 0 }];
    let listCalls = 0;
    const container = env.mkNode('div');
    const ctx: any = {
      state: { workspaceId: 'ws-1', harnessTarget: { mode: 'project', nodeId: 'node-1' }, availableModels: [] },
      showToast: () => {},
      setSelectedNodeInfo: () => {},
      invokeIpc: async (ch: string, payload: any) => {
        if (ch === 'dag:getWorkspaceGraph') return { nodes: [{ id: 'node-1', data: { label: 'Chat 1', provider: 'gemini', modelId: 'gemini-2.5-pro' } }], edges: [], groups: [] };
        if (ch === 'orchestrator:getNodeTranscript') return { transcript: [] };
        if (ch === 'agentTasks:list') { listCalls += 1; return { tasks: payload.scope === 'workspace' ? tasks : tasks.filter((t) => t.nodeId === 'node-1') }; }
        return {};
      },
    };

    await mountNodeHarnessView(container, ctx);
    await tick();

    const taskEs = env.streams.find((s) => s.url.includes('task.updated'));
    assert.ok(taskEs, 'expected EventSource subscribed to task.updated');
    assert.match(container.querySelector('.harness-task-progress')!.textContent, /0\/1 done/);
    assert.equal(container.querySelector('[data-badge="tasks"]')!.textContent, '1');

    const beforeForeign = listCalls;
    taskEs.emit('task.updated', { topic: 'task.updated', workspaceId: 'ws-other', payload: { mode: 'project', nodeId: 'node-1', tasks: [] } });
    await tick();
    assert.equal(listCalls, beforeForeign);

    tasks = [
      { id: 't1', nodeId: 'node-1', title: 'Init task', status: 'completed', ownerKind: 'node', blockedBy: [], isReady: false, sortOrder: 0 },
      { id: 't2', nodeId: 'node-1', title: 'Synced task', status: 'in_progress', ownerKind: 'subagent', blockedBy: [], isReady: false, sortOrder: 1 },
      { id: 't3', nodeId: 'node-1', title: 'Next task', status: 'pending', ownerKind: 'node', blockedBy: [], isReady: true, sortOrder: 2 },
    ];
    taskEs.emit('task.updated', { topic: 'task.updated', workspaceId: 'ws-1', payload: { mode: 'project', nodeId: 'node-1', action: 'update', tasks } });
    await tick();

    assert.match(container.querySelector('.harness-task-progress')!.textContent, /1\/3 done/);
    assert.equal(container.querySelector('[data-badge="tasks"]')!.textContent, '2');

    ctx.state.activeHarnessCleanup?.();
    assert.equal(taskEs.closed, true);
  } finally { env.restore(); }
});
