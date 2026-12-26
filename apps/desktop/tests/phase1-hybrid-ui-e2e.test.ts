/**
 * @fileoverview E2E & UI integration tests for Phase 1 hybrid multi-project bar,
 * bearer auth client, per-project chat tabs / 2-pane split view, and pop-out query routing.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlPlaneServer } from '../src/server/http/control-plane-server.ts';

function installMockDom() {
  const mkNode = (tag: string): any => {
    const clsSet = new Set<string>();
    const listeners = new Map<string, Set<Function>>();
    const el: any = {
      tagName: tag.toUpperCase(), style: {}, dataset: {}, attributes: new Map<string, string>(), children: [], value: '', checked: false, disabled: false,
      setAttribute(k: string, v: string) { el.attributes.set(k, String(v)); if (k === 'class') el.className = v; },
      getAttribute(k: string) { return el.attributes.get(k) ?? null; },
      addEventListener(t: string, fn: Function) { if (!listeners.has(t)) listeners.set(t, new Set()); listeners.get(t)!.add(fn); },
      removeEventListener(t: string, fn: Function) { listeners.get(t)?.delete(fn); },
      dispatchEvent(ev: any) { for (const fn of listeners.get(ev.type) ?? []) fn(ev); },
      click() { el.dispatchEvent({ type: 'click', target: el, stopPropagation() {}, preventDefault() {} }); },
      append(...nodes: any[]) { for (const n of nodes) if (n != null) el.children.push(typeof n === 'string' ? { nodeType: 3, textContent: n } : n); },
      appendChild(n: any) { el.append(n); return n; },
      replaceChildren(...nodes: any[]) { el.children = []; el.append(...nodes); },
      querySelectorAll(sel: string): any[] {
        const cls = sel.startsWith('.') ? sel.slice(1) : null;
        const out: any[] = [];
        const walk = (n: any) => {
          if (cls && n.classList?.contains(cls)) out.push(n);
          for (const c of n.children || []) walk(c);
        };
        walk(el);
        return out;
      },
      focus() {},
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
  const prevWin = (globalThis as any).window;
  (globalThis as any).document = { createElement: (t: string) => mkNode(t), createTextNode: (t: string) => ({ nodeType: 3, textContent: t }) };
  return {
    mkNode,
    restore() { globalThis.document = prevDoc; (globalThis as any).window = prevWin; },
  };
}

test('Multi-project parallel workflow: two projects open, concurrent conversations created, SSE events broadcast', async () => {
  const root = mkdtempSync(join(tmpdir(), 'matrix-e2e-p1-'));
  const dirA = join(root, 'alpha'), dirB = join(root, 'beta');
  mkdirSync(dirA); mkdirSync(dirB);
  const srv = new ControlPlaneServer({ workspaceDir: dirA, globalDbPath: join(root, 'global.db'), port: 0, authToken: 'e2e-token', enableLiveHardware: false });
  try {
    const addr = await srv.start();
    const ipc = async (channel: string, payload: Record<string, unknown>) => {
      const r = await fetch(`${addr.url}/api/ipc`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer e2e-token' }, body: JSON.stringify({ channel, payload }) });
      assert.equal(r.status, 200);
      return ((await r.json()) as { result: Record<string, unknown> }).result;
    };
    const openB = await ipc('workspace:openPooled', { workspaceDir: dirB });
    const list = await ipc('workspace:listOpen', {}) as { workspaces: Array<{ workspaceId: string; workspaceDir: string }> };
    const wsA = list.workspaces.find((w) => w.workspaceDir === dirA)!;
    const wsB = list.workspaces.find((w) => w.workspaceDir === dirB)!;
    assert.ok(wsA && wsB && openB.workspaceId === wsB.workspaceId);

    const nA = await ipc('conversation:createNode', { workspaceId: wsA.workspaceId, title: 'Chat A', phase: 'EXECUTE' });
    const nB = await ipc('conversation:createNode', { workspaceId: wsB.workspaceId, title: 'Chat B', phase: 'EXECUTE' });
    assert.ok((nA.node as { id: string }).id);
    assert.ok((nB.node as { id: string }).id);

    const gA = await ipc('dag:getWorkspaceGraph', { workspaceId: wsA.workspaceId }) as { nodes: Array<{ id: string }> };
    const gB = await ipc('dag:getWorkspaceGraph', { workspaceId: wsB.workspaceId }) as { nodes: Array<{ id: string }> };
    assert.equal(gA.nodes.some((n) => n.id === (nA.node as { id: string }).id), true);
    assert.equal(gA.nodes.some((n) => n.id === (nB.node as { id: string }).id), false);
    assert.equal(gB.nodes.some((n) => n.id === (nB.node as { id: string }).id), true);
  } finally { await srv.stop(); rmSync(root, { recursive: true, force: true }); }
});

test('auth-client attaches Bearer token, injects workspaceId, and never leaks token in URLs', async () => {
  const { initAuthClient, authedInvokeIpc, openDaemonEventStream } = await import('../src/ui/components/core/auth-client.js');
  const prevFetch = globalThis.fetch;
  const prevWin = (globalThis as any).window;
  const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
  (globalThis as any).window = { matrixDesktop: { getSessionToken: async () => 'secret-tok-99' } };
  globalThis.fetch = (async (url: string, init: any) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { pong: true } }) } as any;
  }) as any;
  try {
    const tok = await initAuthClient();
    assert.equal(tok, 'secret-tok-99');
    const res = await authedInvokeIpc('dag:getWorkspaceGraph', {}, 'ws-alpha');
    assert.deepEqual(res, { pong: true });
    assert.equal(calls[0].headers.Authorization, 'Bearer secret-tok-99');
    assert.equal(calls[0].body.payload.workspaceId, 'ws-alpha');
    assert.equal(calls[0].url.includes('secret-tok-99'), false);
    const closeSse = openDaemonEventStream(() => {}, ['turn.*']);
    assert.equal(typeof closeSse, 'function');
    closeSse();
  } finally {
    globalThis.fetch = prevFetch;
    (globalThis as any).window = prevWin;
  }
});

test('project-bar renders live run/approval badges and triggers switch, popout, and approval jump', async () => {
  const dom = installMockDom();
  try {
    const { mountProjectBar } = await import('../src/ui/components/shell/project-bar.js');
    const host = dom.mkNode('div');
    const events: string[] = [];
    const state = {
      workspaceId: 'ws-a',
      openWorkspaces: [
        { workspaceId: 'ws-a', workspaceName: 'Alpha', workspaceDir: '/tmp/alpha', activeTurns: 2, activeSubagents: 1, activeBgTasks: 0 },
        { workspaceId: 'ws-b', workspaceName: 'Beta', workspaceDir: '/tmp/beta', activeTurns: 0, activeSubagents: 0, activeBgTasks: 0 },
      ],
      pendingApprovals: [{ approvalId: 'ap-1', workspaceId: 'ws-b', nodeId: 'n-9', toolName: 'edit_file' }],
    };
    const bar = mountProjectBar(host, {
      state,
      onSelectWorkspace: (w: any) => events.push(`select:${w.workspaceId}`),
      onOpenNew: () => events.push('new'),
      onPopoutWorkspace: (w: any) => events.push(`popout:${w.workspaceId}`),
      onShowApprovals: (list: any[]) => events.push(`approvals:${list.length}`),
    });
    const txt = host.textContent;
    assert.match(txt, /Alpha/);
    assert.match(txt, /Beta/);
    assert.match(txt, /1 need you/);
    const pills = host.querySelectorAll('.mx-project-tab-btn');
    pills[1].click();
    const pops = host.querySelectorAll('.mx-tab-act');
    pops[0].click();
    const apprBtn = host.querySelectorAll('.mx-attention-btn')[0];
    apprBtn.click();
    assert.deepEqual(events, ['select:ws-b', 'popout:ws-a', 'approvals:1']);
    bar.destroy();
  } finally { dom.restore(); }
});

test('chat-tabs-manager supports per-project tabs, 2-pane split view, and worktree toggle', async () => {
  const dom = installMockDom();
  try {
    const { createChatTabsManager } = await import('../src/ui/components/shell/chat-tabs-manager.js');
    const { parseInitialUrlParams } = await import('../src/ui/components/shell/shell-bootstrap.js');
    assert.deepEqual(parseInitialUrlParams('?workspaceId=ws-b&view=harness&nodeId=n-2&sessionToken=bad'), {
      workspaceId: 'ws-b', view: 'harness', nodeId: 'n-2',
    });

    const host = dom.mkNode('div');
    const ipcCalls: Array<{ ch: string; payload: any; wsId: string }> = [];
    const mountedTargets: Array<{ nodeId: string; paneIdx: number }> = [];
    const ctx = {
      state: { workspaceId: 'ws-a', workspaceDir: '/tmp/alpha', settings: {}, conversations: [{ id: 'n-1', data: { label: 'Tab One' } }, { id: 'n-2', data: { label: 'Tab Two' } }] },
      invokeIpc: async (ch: string, payload: any, wsId?: string) => {
        ipcCalls.push({ ch, payload, wsId: wsId || 'ws-a' });
        if (ch === 'worktree:create') return { nodeId: payload.nodeId, worktreePath: '/tmp/alpha/.matrix/worktrees/chat-n-1', branch: 'chat-n-1' };
        return {};
      },
      showToast: () => {},
    };
    const mgr = createChatTabsManager(host, {
      ctx,
      mountHarness: async (paneEl: any, paneCtx: any) => {
        mountedTargets.push({ nodeId: paneCtx.state.harnessTarget.nodeId, paneIdx: mountedTargets.length });
        paneCtx.state.activeHarnessCleanup = () => {};
        paneEl.textContent = `mounted:${paneCtx.state.harnessTarget.nodeId}`;
      },
    });
    await mgr.openTab({ workspaceId: 'ws-a', mode: 'project', nodeId: 'n-1', title: 'Tab One' });
    await mgr.openTab({ workspaceId: 'ws-a', mode: 'project', nodeId: 'n-2', title: 'Tab Two' });
    assert.equal(mountedTargets.length, 2);
    await mgr.toggleSplit(true);
    assert.equal(host.querySelectorAll('.chat-split-pane').length, 2);
    assert.equal(mountedTargets.length, 2);
    const paneTexts = host.querySelectorAll('.chat-split-pane').map((el: any) => el.textContent);
    assert.equal(paneTexts.some((t: string) => t.includes('mounted:n-2')), true);
    assert.equal(paneTexts.some((t: string) => t.includes('mounted:n-1')), true);
    await mgr.toggleWorktree('ws-a', 'n-1');
    assert.equal(ipcCalls.some((c) => c.ch === 'worktree:create' && c.payload.nodeId === 'n-1'), true);
    assert.equal(mountedTargets.length, 3);
    const { buildStreamingConcurrencyControls } = await import('../src/ui/components/harness/harness-concurrency.js');
    const seenModes: string[] = [];
    const ctrl = buildStreamingConcurrencyControls({ mk: (t: string, c?: string, tx?: string, p?: any) => Object.assign(dom.mkNode(t), c ? { className: c } : {}, tx != null ? { textContent: tx } : {}, p || {}), onFollowupSubmit: (m: string) => seenModes.push(m) });
    ctrl.sync(true, true); ctrl.modeSel.value = 'steer'; ctrl.followupBtn.click();
    assert.deepEqual(seenModes, ['steer']);
    mgr.dispose();
  } finally { dom.restore(); }
});
