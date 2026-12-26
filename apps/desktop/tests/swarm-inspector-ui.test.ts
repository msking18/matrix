/**
 * @fileoverview TDD tests for Phase 4 Task 8: Swarm Inspector UI, lossless artifact modal,
 * and live `swarm.*` SSE updates in `harness-side-drawer.js`.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const tick = () => new Promise((r) => setTimeout(r, 10));

function installMockEnv() {
  let modalRoot: any = null;
  const mkNode = (tag: string): any => {
    const cls = new Set<string>(), ls = new Map<string, Set<Function>>();
    const el: any = {
      tagName: tag.toUpperCase(), style: {}, dataset: {}, attributes: new Map<string, string>(),
      children: [], value: '', checked: false, disabled: false, hidden: false, open: false,
      setAttribute(k: string, v: string) { el.attributes.set(k, String(v)); if (k === 'class') el.className = v; if (k.startsWith('data-')) el.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v); },
      getAttribute(k: string) { return el.attributes.get(k) ?? null; },
      addEventListener(t: string, fn: Function) { if (!ls.has(t)) ls.set(t, new Set()); ls.get(t)!.add(fn); },
      removeEventListener(t: string, fn: Function) { ls.get(t)?.delete(fn); },
      dispatchEvent(ev: any) { for (const fn of ls.get(ev.type) ?? []) fn({ target: el, preventDefault() {}, stopPropagation() {}, ...ev }); },
      click() { if (!el.disabled) el.dispatchEvent({ type: 'click' }); },
      append(...ns: any[]) { for (const n of ns) if (n != null) { const node = typeof n === 'string' ? { nodeType: 3, textContent: n } : n; node.parentElement = el; el.children.push(node); } },
      appendChild(n: any) { el.append(n); return n; },
      replaceChildren(...ns: any[]) { el.children = []; el.append(...ns); },
      remove() { el._removed = true; }, focus() {}, blur() {}, closest(sel: string) { let cur: any = el; while (cur) { if (cur.matches?.(sel)) return cur; cur = cur.parentElement; } return null; },
      getBoundingClientRect() { return { width: 320, height: 480 }; },
      matches(sel: string): boolean {
        if (sel.startsWith('.')) return sel.slice(1).split('.').every((c) => cls.has(c));
        if (sel.startsWith('[')) {
          const attrs = [...sel.matchAll(/\[([^=\]]+)="([^"]*)"\]/g)];
          return attrs.length > 0 && attrs.every((m) => el.getAttribute(m[1]) === m[2]);
        }
        return el.tagName.toLowerCase() === sel.toLowerCase();
      },
      querySelectorAll(sel: string): any[] { const out: any[] = []; const walk = (n: any) => { if (n.matches?.(sel)) out.push(n); for (const c of n.children || []) walk(c); }; walk(el); return out; },
      querySelector(sel: string) { return el.querySelectorAll(sel)[0] ?? null; },
      get className() { return [...cls].join(' '); },
      set className(v: string) { cls.clear(); for (const c of String(v || '').split(/\s+/).filter(Boolean)) cls.add(c); },
      classList: {
        add(...cs: string[]) { cs.forEach((c) => cls.add(c)); }, remove(...cs: string[]) { cs.forEach((c) => cls.delete(c)); },
        toggle(c: string, f?: boolean) { const on = f === undefined ? !cls.has(c) : Boolean(f); if (on) cls.add(c); else cls.delete(c); return on; },
        contains(c: string) { return cls.has(c); },
      },
      get options() { return el.children; },
      get textContent(): string { return (el._txt ?? '') + el.children.map((c: any) => c.textContent || '').join(''); },
      set textContent(v: string) { el._txt = String(v ?? ''); el.children = []; },
    };
    return el;
  };
  modalRoot = mkNode('div');
  const winLs = new Map<string, Set<Function>>(), streams: any[] = [];
  class MockEventSource {
    url: string; closed = false; listeners = new Map<string, Set<Function>>(); onmessage: Function | null = null;
    constructor(url: string) { this.url = url; streams.push(this); }
    addEventListener(t: string, fn: Function) { if (!this.listeners.has(t)) this.listeners.set(t, new Set()); this.listeners.get(t)!.add(fn); }
    emit(topic: string, data: unknown) { const msg = { data: JSON.stringify(data) }; for (const fn of this.listeners.get(topic) ?? []) fn(msg); }
    close() { this.closed = true; }
  }
  const prev = { doc: globalThis.document, win: (globalThis as any).window, es: (globalThis as any).EventSource };
  (globalThis as any).document = { createElement: (t: string) => mkNode(t), createDocumentFragment: () => mkNode('fragment'), createTextNode: (t: string) => ({ nodeType: 3, textContent: t }), getElementById: (id: string) => (id === 'modal-root' ? modalRoot : null) };
  (globalThis as any).window = { innerWidth: 1440, addEventListener(t: string, fn: Function) { if (!winLs.has(t)) winLs.set(t, new Set()); winLs.get(t)!.add(fn); }, removeEventListener(t: string, fn: Function) { winLs.get(t)?.delete(fn); }, dispatchEvent(ev: any) { for (const fn of winLs.get(ev.type) ?? []) fn(ev); } };
  (globalThis as any).EventSource = MockEventSource;
  return { mkNode, modalRoot, streams, restore() { globalThis.document = prev.doc; (globalThis as any).window = prev.win; (globalThis as any).EventSource = prev.es; } };
}

test('1. inspector-swarm-panel renders badges, budget meter, worker controls, IPC feed, messaging & conflict actions', async () => {
  const env = installMockEnv();
  try {
    const { renderInspectorSwarmSection, formatSwarmStatusBadge, formatSwarmBudget } = await import('../src/ui/components/inspector/inspector-swarm-panel.js');
    for (const st of ['RUNNING', 'WAITING', 'PAUSED', 'CONFLICT', 'COMPLETED', 'FAILED', 'ABORTED']) assert.equal(formatSwarmStatusBadge(st).label, st);
    assert.equal(formatSwarmBudget({ spentUsd: 0.5, budgetUsd: 2, spentTokens: 5000, budgetTokens: 10000 }).pct, 50);

    const calls: Array<{ ch: string; payload: any }> = [];
    const host = env.mkNode('div');
    const ctx = {
      showToast: () => {},
      invokeIpc: async (ch: string, payload: any) => {
        calls.push({ ch, payload });
        if (ch === 'swarm:list') return { swarms: [{
          session: { id: 'sw-1', title: 'Auth Refactor', status: 'CONFLICT', isolationMode: 'worktree', spentUsd: 0.5, budgetUsd: 2.0, spentTokens: 5000, budgetTokens: 10000, mergeReportJson: JSON.stringify({ conflicts: [{ filePath: 'src/auth.ts', reason: 'OVERLAPPING_EDIT', involvedNodeIds: ['w-1', 'w-2'] }] }) },
          workers: [
            { id: 'w-1', swarmId: 'sw-1', name: 'backend', role: 'coder', status: 'RUNNING', editedFiles: ['src/auth.ts'], totalTokens: 3000, costUsd: 0.3, outputArtifactId: 'art-1' },
            { id: 'w-2', swarmId: 'sw-1', name: 'frontend', role: 'ui', status: 'PAUSED', editedFiles: [], totalTokens: 1500, costUsd: 0.15, outputArtifactId: null },
            { id: 'w-3', swarmId: 'sw-1', name: 'qa', role: 'tester', status: 'WAITING', editedFiles: [], totalTokens: 500, costUsd: 0.05, outputArtifactId: null },
          ],
        }] };
        if (ch === 'swarm:get') return { swarm: null, messages: [{ id: 'm-1', fromName: 'backend', toTarget: 'coordinator', kind: 'blocker', summary: 'Conflict on src/auth.ts', artifactIds: ['art-1'] }] };
        if (ch === 'swarm:getArtifact') return { ok: true, artifactId: 'art-1', kind: 'output', title: 'Out', totalChars: 5, offset: 0, nextOffset: null, content: 'hello', sha256: 'abc123' };
        return { ok: true, wokeWorker: true, restoredFiles: ['src/auth.ts'], swarm: { session: { id: 'sw-1', status: 'COMPLETED' }, workers: [] } };
      },
    };
    renderInspectorSwarmSection(host, { node: { id: 'node-1' }, ctx, onRefresh: () => {} });
    await tick();

    assert.match(host.textContent, /Auth Refactor/);
    assert.match(host.textContent, /CONFLICT/);
    assert.match(host.textContent, /1 active/);
    assert.match(host.textContent, /1 waiting/);

    host.querySelector('[data-action="inspect-swarm"]')!.click();
    await tick();
    assert.ok(env.modalRoot.querySelector('.swarm-overlay-backdrop'), 'expected lighter swarm-overlay-backdrop');
    assert.ok(env.modalRoot.querySelector('.modal-dialog.swarm-overlay-dialog'), 'expected centered modal-dialog.swarm-overlay-dialog (not modal-drawer)');
    assert.equal(env.modalRoot.querySelector('.modal-drawer'), null, 'must not mount as narrow side drawer');
    assert.match(env.modalRoot.textContent, /IPC Message Board/);
    assert.match(env.modalRoot.textContent, /Conflict on src\/auth\.ts/);
    env.modalRoot.querySelector('[data-action="mc-resolve-agent"]')!.click();
    env.modalRoot.querySelector('[data-action="mc-resolve-manual"]')!.click();
    env.modalRoot.querySelector('[data-action="mc-pause-worker"]')!.click();
    env.modalRoot.querySelector('[data-action="mc-revert-worker"]')!.click();
    env.modalRoot.querySelector('[data-role="mc-msg-target"]')!.value = 'backend';
    env.modalRoot.querySelector('[data-role="mc-msg-input"]')!.value = 'Use JWT';
    env.modalRoot.querySelector('[data-action="mc-send-message"]')!.click();
    await tick();

    env.modalRoot.querySelector('[data-action="mc-view-output"]')!.click();
    await tick();

    for (const [ch, key, val] of [
      ['swarm:pauseWorker', 'workerId', 'w-1'],
      ['swarm:revertWorker', 'workerId', 'w-1'],
      ['swarm:resolveConflict', 'strategy', 'agent'], ['swarm:resolveConflict', 'strategy', 'manual'],
      ['swarm:getArtifact', 'artifactId', 'art-1'], ['swarm:sendMessage', 'text', 'Use JWT'],
    ]) assert.equal(calls.some((c) => c.ch === ch && c.payload?.[key] === val), true, `expected ${ch} (${key}=${val})`);
    env.modalRoot.querySelector('[data-action="mc-close"]')?.click();
  } finally { env.restore(); }
});

test('2. swarm-artifact-modal paginates lossless slices via swarm:getArtifact without truncation', async () => {
  const env = installMockEnv();
  try {
    const { openSwarmArtifactModal } = await import('../src/ui/components/swarm/swarm-artifact-modal.js');
    const full = 'AAAA-BBBB-CCCC-DDDD';
    const slices: Record<number, { content: string; nextOffset: number | null }> = { 0: { content: 'AAAA-', nextOffset: 5 }, 5: { content: 'BBBB-', nextOffset: 10 }, 10: { content: 'CCCC-DDDD', nextOffset: null } };
    const ctx = { showToast: () => {}, invokeIpc: async (ch: string, payload: any) => { assert.equal(ch, 'swarm:getArtifact'); const s = slices[payload.offset ?? 0]; return { ok: true, artifactId: 'art-9', kind: 'output', title: 'Full Log', totalChars: full.length, offset: payload.offset ?? 0, nextOffset: s.nextOffset, content: s.content, sha256: 'deadbeefcafe1234' }; } };
    openSwarmArtifactModal({ ctx, artifactId: 'art-9', title: 'Worker Output' });
    await tick();
    const pre = env.modalRoot.querySelector('.swarm-artifact-pre')!;
    assert.equal(pre.textContent, 'AAAA-');
    assert.match(env.modalRoot.textContent, /deadbeefcafe1234/);
    env.modalRoot.querySelector('[data-action="load-more"]')!.click();
    await tick();
    assert.equal(pre.textContent, 'AAAA-BBBB-');
    env.modalRoot.querySelector('[data-action="load-all"]')!.click();
    await tick();
    assert.equal(pre.textContent, full);
  } finally { env.restore(); }
});

test('3. harness-side-drawer updates Agents badge & refreshes live on swarm.* SSE events + CSS/HTML checks', async () => {
  const env = installMockEnv();
  try {
    const { buildHarnessSideDrawer } = await import('../src/ui/components/inspector/harness-side-drawer.js');
    let swarmStatus = 'RUNNING', listCalls = 0;
    const ctx = {
      state: { workspaceId: 'ws-1' }, showToast: () => {},
      invokeIpc: async (ch: string) => {
        if (ch === 'agentTasks:list') return { tasks: [] };
        if (ch === 'subagent:list') return { subagents: [{ subagentId: 'sub-1', role: 'reviewer', status: 'COMPLETED', provider: 'gemini', modelId: 'gemini-2.5-pro' }] };
        if (ch === 'swarm:list') { listCalls += 1; return { swarms: [{ session: { id: 'sw-1', title: 'Live Swarm', status: swarmStatus, spentUsd: 0, budgetUsd: 1, spentTokens: 0, budgetTokens: 1000 }, workers: [] }] }; }
        if (ch === 'swarm:get') return { swarm: null, messages: [] };
        return {};
      },
    };
    const drawer = buildHarnessSideDrawer({ node: { id: 'node-1', data: {} }, handoffMd: '', ctx });
    await tick();
    const badge = drawer.el.querySelector('[data-badge="swarm"]')!;
    assert.equal(badge.textContent, '1');
    drawer.el.querySelector('[data-tab="agents"]')!.click();
    await tick();
    assert.equal(drawer.el.querySelectorAll('.inspector-sub-card').length, 1);
    drawer.el.querySelector('[data-tab="swarm"]')!.click();
    await tick();
    assert.match(drawer.el.textContent, /Live Swarm/);

    const swarmEs = env.streams.find((s) => s.url.includes('swarm.*'));
    assert.ok(swarmEs, 'drawer should subscribe to swarm.* SSE');
    const before = listCalls;
    swarmStatus = 'CONFLICT';
    swarmEs.emit('swarm.conflict', { topic: 'swarm.conflict', workspaceId: 'ws-1', payload: { swarmId: 'sw-1', conflicts: ['a.ts'] } });
    assert.equal(badge.className.includes('badge-danger'), true);
    await tick();
    assert.equal(listCalls > before, true);
    assert.match(drawer.el.textContent, /CONFLICT/);

    swarmStatus = 'COMPLETED';
    swarmEs.emit('swarm.completed', { topic: 'swarm.completed', workspaceId: 'ws-1', payload: { swarmId: 'sw-1' } });
    assert.equal(badge.textContent, '0');
    await tick();
    drawer.dispose();

    const html = readFileSync(new URL('../src/ui/index.html', import.meta.url), 'utf8');
    const css = readFileSync(new URL('../src/ui/styles/views/swarm-inspector.css', import.meta.url), 'utf8');
    assert.equal(html.includes('/styles/views/swarm-inspector.css'), true);
    assert.equal(css.includes('flex-direction: column') && css.includes('flex-shrink: 0'), true);
    assert.equal(css.includes('.view-stack') || css.includes('.topbar-left'), false);
  } finally { env.restore(); }
});
