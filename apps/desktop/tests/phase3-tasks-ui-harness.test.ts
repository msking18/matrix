/**
 * @fileoverview TDD tests for Phase 3 Task 5: Harness pinned collapsible task bar
 * (`createHarnessTaskBar`), inline milestone rows (`createTaskMilestoneRow`), and
 * live SSE stream integration (`harness-stream-renderer.js`).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

function installMockDom() {
  const mkNode = (tag: string): any => {
    const clsSet = new Set<string>();
    const listeners = new Map<string, Set<Function>>();
    const el: any = {
      tagName: tag.toUpperCase(), style: {}, dataset: {}, attributes: new Map<string, string>(),
      children: [], value: '', checked: false, disabled: false, hidden: false, open: false, scrollTop: 0, scrollHeight: 0,
      setAttribute(k: string, v: string) {
        el.attributes.set(k, String(v));
        if (k === 'class') el.className = v;
        if (k.startsWith('data-')) el.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v);
      },
      getAttribute(k: string) { return el.attributes.get(k) ?? null; },
      addEventListener(t: string, fn: Function) { if (!listeners.has(t)) listeners.set(t, new Set()); listeners.get(t)!.add(fn); },
      removeEventListener(t: string, fn: Function) { listeners.get(t)?.delete(fn); },
      dispatchEvent(ev: any) { for (const fn of listeners.get(ev.type) ?? []) fn({ target: el, preventDefault() {}, stopPropagation() {}, ...ev }); },
      click() { if (!el.disabled) el.dispatchEvent({ type: 'click' }); },
      append(...nodes: any[]) {
        for (const n of nodes) {
          if (n == null) continue;
          const node = typeof n === 'string' ? { nodeType: 3, textContent: n } : n;
          if (node.parentNode?.children) {
            const idx = node.parentNode.children.indexOf(node);
            if (idx >= 0) node.parentNode.children.splice(idx, 1);
          }
          if (typeof node === 'object') node.parentNode = el;
          el.children.push(node);
        }
      },
      appendChild(n: any) { el.append(n); return n; },
      replaceChildren(...nodes: any[]) { for (const c of el.children) if (c && typeof c === 'object') c.parentNode = null; el.children = []; el.append(...nodes); },
      remove() {
        if (el.parentNode?.children) {
          const idx = el.parentNode.children.indexOf(el);
          if (idx >= 0) el.parentNode.children.splice(idx, 1);
          el.parentNode = null;
        }
      },
      focus() {},
      blur() {},
      matches(sel: string): boolean {
        if (sel.startsWith('.')) return clsSet.has(sel.slice(1));
        const m = sel.match(/^\[([^=\]]+)="([^"]*)"\]$/);
        if (m) return el.getAttribute(m[1]) === m[2];
        return el.tagName.toLowerCase() === sel.toLowerCase();
      },
      querySelectorAll(sel: string): any[] {
        const out: any[] = [];
        const walk = (n: any) => {
          if (n.matches?.(sel)) out.push(n);
          for (const c of n.children || []) walk(c);
        };
        walk(el);
        return out;
      },
      querySelector(sel: string) { return el.querySelectorAll(sel)[0] ?? null; },
      get className() { return [...clsSet].join(' '); },
      set className(v: string) { clsSet.clear(); for (const c of String(v || '').split(/\s+/).filter(Boolean)) clsSet.add(c); },
      classList: {
        add(...cs: string[]) { cs.forEach((c) => clsSet.add(c)); },
        remove(...cs: string[]) { cs.forEach((c) => clsSet.delete(c)); },
        toggle(c: string, f?: boolean) { const on = f === undefined ? !clsSet.has(c) : Boolean(f); if (on) clsSet.add(c); else clsSet.delete(c); return on; },
        contains(c: string) { return clsSet.has(c); },
      },
      get textContent(): string { return (el._txt ?? '') + el.children.map((c: any) => c.textContent || '').join(''); },
      set textContent(v: string) { el._txt = String(v ?? ''); el.children = []; },
    };
    return el;
  };
  const prevDoc = globalThis.document;
  (globalThis as any).document = { createElement: (t: string) => mkNode(t), createTextNode: (t: string) => ({ nodeType: 3, textContent: t }) };
  return { mkNode, restore() { globalThis.document = prevDoc; } };
}

test('createHarnessTaskBar renders collapsed/expanded states, CRUD, reorder, and live updates', async () => {
  const dom = installMockDom();
  try {
    const { createHarnessTaskBar } = await import('../src/ui/components/harness/harness-task-bar.js');
    const ipcCalls: Array<{ ch: string; payload: any }> = [];
    let tasks = [
      { id: 't1', title: 'Write schema', status: 'completed', sortOrder: 0, blockedBy: [], isReady: false },
      { id: 't2', title: 'Build UI bar', status: 'in_progress', sortOrder: 1, blockedBy: [], isReady: false },
      { id: 't3', title: 'Run tests', status: 'pending', sortOrder: 2, blockedBy: ['t2'], isReady: false },
    ];
    const ctx = {
      state: { workspaceId: 'ws-1' },
      showToast: () => {},
      invokeIpc: async (ch: string, payload: any) => {
        ipcCalls.push({ ch, payload });
        if (ch === 'agentTasks:list') return { tasks };
        if (ch === 'agentTasks:create') {
          const created = { id: 't4', title: payload.title, status: 'pending', sortOrder: tasks.length, blockedBy: [], isReady: true };
          tasks = [...tasks, created];
          return { task: created, tasks };
        }
        if (ch === 'agentTasks:update') {
          tasks = tasks.map((t) => (t.id === payload.taskId ? { ...t, ...(payload.status ? { status: payload.status } : {}), ...(payload.title ? { title: payload.title } : {}) } : t));
          return { task: tasks.find((t) => t.id === payload.taskId), tasks };
        }
        if (ch === 'agentTasks:reorder') {
          const byId = new Map(tasks.map((t) => [t.id, t]));
          tasks = payload.orderedIds.map((id: string, idx: number) => ({ ...byId.get(id)!, sortOrder: idx }));
          return { tasks };
        }
        if (ch === 'agentTasks:delete') {
          tasks = tasks.filter((t) => t.id !== payload.taskId);
          return { deleted: true, taskId: payload.taskId, tasks };
        }
        return {};
      },
    };

    const bar = createHarnessTaskBar({ mode: 'project', nodeId: 'node-1', ctx });
    await bar.refresh();

    assert.equal(bar.el.dataset.collapsed, 'true');
    assert.match(bar.el.querySelector('.harness-task-progress')!.textContent, /1\/3 done/);
    assert.match(bar.el.querySelector('.harness-task-preview')!.textContent, /Build UI bar/);

    bar.el.querySelector('[data-action="toggle-expand"]')!.click();
    assert.equal(bar.el.dataset.collapsed, 'false');
    assert.equal(bar.el.querySelectorAll('.harness-task-row').length, 3);

    const row3 = bar.el.querySelectorAll('.harness-task-row')[2];
    row3.querySelector('[data-action="cycle-status"]')!.click();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(ipcCalls.some((c) => c.ch === 'agentTasks:update' && c.payload.taskId === 't3' && c.payload.status === 'in_progress'), true);

    bar.el.querySelectorAll('.harness-task-row')[2].querySelector('[data-action="cycle-status"]')!.click();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(ipcCalls.some((c) => c.ch === 'agentTasks:update' && c.payload.taskId === 't3' && c.payload.status === 'completed'), true);
    assert.match(bar.el.querySelector('.harness-task-progress')!.textContent, /2\/3 done/);

    bar.el.querySelectorAll('.harness-task-row')[2].querySelector('[data-action="skip"]')!.click();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(ipcCalls.some((c) => c.ch === 'agentTasks:update' && c.payload.taskId === 't3' && c.payload.status === 'skipped'), true);

    bar.el.querySelector('[data-action="show-add"]')!.click();
    const addIn = bar.el.querySelector('.harness-task-add-input')!;
    addIn.value = 'Verify modularity';
    bar.el.querySelector('[data-action="submit-add"]')!.click();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(ipcCalls.some((c) => c.ch === 'agentTasks:create' && c.payload.title === 'Verify modularity'), true);
    assert.equal(bar.el.querySelectorAll('.harness-task-row').length, 4);

    bar.el.querySelectorAll('.harness-task-row')[0].querySelector('[data-action="edit"]')!.click();
    const editIn = bar.el.querySelector('.harness-task-edit-input')!;
    editIn.value = 'Write SQLite schema';
    editIn.dispatchEvent({ type: 'keydown', key: 'Enter' });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(ipcCalls.some((c) => c.ch === 'agentTasks:update' && c.payload.taskId === 't1' && c.payload.title === 'Write SQLite schema'), true);

    bar.el.querySelectorAll('.harness-task-row')[0].querySelector('[data-action="move-down"]')!.click();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(ipcCalls.some((c) => c.ch === 'agentTasks:reorder' && c.payload.orderedIds[0] === 't2'), true);

    bar.el.querySelectorAll('.harness-task-row')[3].querySelector('[data-action="delete"]')!.click();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(ipcCalls.some((c) => c.ch === 'agentTasks:delete' && c.payload.taskId === 't4'), true);

    bar.applyTaskListUpdate([{ id: 't9', title: 'Live task', status: 'in_progress', sortOrder: 0, blockedBy: [], isReady: false }]);
    assert.equal(bar.getTasks().length, 1);
    assert.match(bar.el.querySelector('.harness-task-progress')!.textContent, /0\/1 done/);

    bar.applyTaskListUpdate([]);
    assert.equal(bar.el.querySelectorAll('.harness-task-row').length, 0);
    assert.ok(bar.el.querySelector('[data-action="show-add"]'));
    bar.dispose();
  } finally { dom.restore(); }
});

test('createTaskMilestoneRow and harness-stream-renderer render TASK_MILESTONE and forward TASK_LIST_UPDATED', async () => {
  const dom = installMockDom();
  try {
    const { createTaskMilestoneRow } = await import('../src/ui/components/harness/harness-task-milestone.js');
    const { createHarnessTrailController } = await import('../src/ui/components/harness/harness-stream-renderer.js');

    const row = createTaskMilestoneRow({ id: 't1', title: 'Implement bar', status: 'in_progress' });
    assert.equal(row.classList.contains('harness-task-milestone'), true);
    assert.match(row.textContent, /Task:\s*Implement bar/);
    assert.match(row.textContent, /in_progress/);

    const host = dom.mkNode('div');
    const stepEvents: any[] = [];
    const trail = createHarnessTrailController(host, { onStepEvent: (ev: any) => stepEvents.push(ev) });
    const live = trail.beginStreamingTurn('turn-1', 'gemini', 'gemini-2.5-pro');

    const nextTasks = [{ id: 't1', title: 'Implement bar', status: 'completed', sortOrder: 0 }];
    live.applyEvent({ eventType: 'status', payload: { state: 'TASK_LIST_UPDATED', tasks: nextTasks } });
    live.applyEvent({ eventType: 'status', payload: { state: 'TASK_MILESTONE', task: nextTasks[0] } });

    assert.deepEqual(stepEvents, [{ kind: 'task_list', tasks: nextTasks }]);
    const milestones = host.querySelectorAll('.harness-task-milestone');
    assert.equal(milestones.length, 1);
    assert.match(milestones[0].textContent, /Implement bar/);
    assert.match(milestones[0].textContent, /completed/);

    stepEvents.length = 0;
    trail.renderTranscript([{
      id: 'turn-2', role: 'assistant', status: 'COMPLETED', content: 'Done',
      events: [{ eventType: 'status', payload: { state: 'TASK_LIST_UPDATED', tasks: nextTasks } }, { eventType: 'status', payload: { state: 'TASK_MILESTONE', task: nextTasks[0] } }],
    }]);
    assert.deepEqual(stepEvents, []);
    const replayed = host.querySelectorAll('.harness-task-milestone');
    assert.equal(replayed.length, 1);
    assert.match(replayed[0].textContent, /Implement bar/);
  } finally { dom.restore(); }
});
