/** @fileoverview Tests for unified 3-pane Swarm Mission Control and Left-Rail Swarms perspective. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const tick = () => new Promise((r) => setTimeout(r, 20));

function installMockEnv() {
  const mkNode = (tag: string) => {
    const attrs = new Map<string, string>(), cls = new Set<string>(), ls = new Map<string, Set<Function>>();
    const el: any = {
      tagName: tag.toUpperCase(), style: {}, children: [] as any[], value: '', disabled: false, hidden: false, open: false, _txt: '',
      setAttribute(k: string, v: string) { attrs.set(k, String(v)); if (k === 'class') el.className = String(v); },
      getAttribute(k: string) { return attrs.get(k) ?? null; },
      addEventListener(t: string, fn: Function) { if (!ls.has(t)) ls.set(t, new Set()); ls.get(t)!.add(fn); },
      click() { for (const fn of ls.get('click') ?? []) fn({ preventDefault() {}, stopPropagation() {} }); },
      focus() {},
      blur() {},
      append(...ns: any[]) { for (const n of ns) if (n != null) { if (typeof n === 'string') el.children.push({ textContent: n }); else if (n.tagName === 'FRAGMENT') el.children.push(...n.children); else el.children.push(n); } },
      replaceChildren(...ns: any[]) { el.children = []; el.append(...ns); },
      closest(sel: string) { return el.matches(sel) ? el : null; },
      matches(sel: string): boolean {
        if (sel.startsWith('.')) return cls.has(sel.slice(1));
        if (sel.startsWith('[')) {
          const m = [...sel.matchAll(/\[([^=\]]+)="([^"]*)"\]/g)];
          return m.length > 0 && m.every((x) => el.getAttribute(x[1]) === x[2]);
        }
        return el.tagName.toLowerCase() === sel.toLowerCase();
      },
      querySelectorAll(sel: string): any[] { const out: any[] = []; const walk = (n: any) => { if (n.matches?.(sel)) out.push(n); for (const c of n.children || []) walk(c); }; walk(el); return out; },
      querySelector(sel: string) { return el.querySelectorAll(sel)[0] ?? null; },
      get className() { return [...cls].join(' '); },
      set className(v: string) { cls.clear(); for (const c of String(v || '').split(/\s+/).filter(Boolean)) cls.add(c); },
      classList: { add(...c: string[]) { c.forEach((x) => cls.add(x)); }, remove(...c: string[]) { c.forEach((x) => cls.delete(x)); }, toggle(c: string, f?: boolean) { const on = f === undefined ? !cls.has(c) : Boolean(f); if (on) cls.add(c); else cls.delete(c); return on; }, contains(c: string) { return cls.has(c); } },
      get textContent(): string { return (el._txt ?? '') + el.children.map((c: any) => c.textContent || '').join(''); },
      set textContent(v: string) { el._txt = String(v ?? ''); el.children = []; },
    };
    return el;
  };
  const modalRoot = mkNode('div'), streams: any[] = [];
  class MockES {
    url: string; closed = false; listeners = new Map<string, Set<Function>>();
    constructor(u: string) { this.url = u; streams.push(this); }
    addEventListener(t: string, fn: Function) { if (!this.listeners.has(t)) this.listeners.set(t, new Set()); this.listeners.get(t)!.add(fn); }
    close() { this.closed = true; }
  }
  const prev = { doc: globalThis.document, win: (globalThis as any).window, es: (globalThis as any).EventSource };
  (globalThis as any).document = { createElement: (t: string) => mkNode(t), createDocumentFragment: () => mkNode('fragment'), createTextNode: (t: string) => ({ nodeType: 3, textContent: t }), getElementById: (id: string) => (id === 'modal-root' ? modalRoot : null) };
  (globalThis as any).window = { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} };
  (globalThis as any).EventSource = MockES;
  return { mkNode, modalRoot, streams, restore() { globalThis.document = prev.doc; (globalThis as any).window = prev.win; (globalThis as any).EventSource = prev.es; } };
}

test('Swarm Mission Control 3-pane layout, filtering, worker selection & Left-Rail perspective', async () => {
  const env = installMockEnv();
  try {
    const { mountSwarmControlView } = await import('../src/ui/views/swarm-control.view.js');
    const container = env.mkNode('div');
    const ctx: any = {
      state: { workspaceId: 'ws-1' }, showToast: () => {},
      invokeIpc: async (ch: string) => {
        if (ch === 'swarm:list') return { swarms: [{
          session: { id: 'sw-9', title: 'API Migration', status: 'RUNNING', isolationMode: 'shared', spentUsd: 0.1, budgetUsd: 1, spentTokens: 2000, budgetTokens: 10000 },
          workers: [
            { id: 'w-a', swarmId: 'sw-9', name: 'backend', role: 'coder', status: 'RUNNING', editedFiles: ['src/api.ts'], totalTokens: 1500, costUsd: 0.08, outputArtifactId: 'art-9' },
            { id: 'w-b', swarmId: 'sw-9', name: 'qa', role: 'reviewer', status: 'WAITING', editedFiles: [], totalTokens: 500, costUsd: 0.02, outputArtifactId: null },
          ],
        }] };
        if (ch === 'swarm:get') return { swarm: null, messages: [
          { id: 'm1', fromAgentId: 'w-a', fromName: 'backend', toTarget: '@qa', kind: 'contract', summary: 'Schema ready' },
          { id: 'm2', fromAgentId: 'w-b', fromName: 'qa', toTarget: 'coordinator', kind: 'blocker', summary: 'Need fixture' },
        ] };
        if (ch === 'swarm:getArtifact') return { ok: true, content: 'API routes updated cleanly' };
        return { ok: true };
      },
    };
    await mountSwarmControlView(container, ctx);
    await tick();

    assert.ok(container.querySelector('[data-role="swarm-picker"]'), 'Left-Rail perspective shows swarm picker');
    assert.match(container.textContent, /API Migration/);
    assert.match(container.textContent, /API routes updated cleanly/);
    assert.match(container.textContent, /Schema ready/);
    assert.match(container.textContent, /Need fixture/);

    container.querySelector('[data-board-filter="blockers"]')!.click();
    await tick();
    assert.doesNotMatch(container.textContent, /Schema ready/);
    assert.match(container.textContent, /Need fixture/);

    container.querySelector('[data-roster-worker="w-b"]')!.click();
    await tick();
    assert.match(container.textContent, /No artifact output recorded yet/);

    assert.equal(typeof ctx.state.activeViewCleanup, 'function');
    ctx.state.activeViewCleanup();
    assert.equal(env.streams.every((s) => s.closed), true);

    const html = readFileSync(new URL('../src/ui/index.html', import.meta.url), 'utf8');
    const css = readFileSync(new URL('../src/ui/styles/views/swarm-control.css', import.meta.url), 'utf8');
    assert.equal(html.includes('data-view="swarms"') && html.includes('/styles/views/swarm-control.css'), true);
    assert.equal(css.includes('.swarm-mc-grid') && css.includes('tabular-nums'), true);
  } finally { env.restore(); }
});

test('Swarm Mission Control formatters & single close button in overlay', async () => {
  const env = installMockEnv();
  try {
    const { formatCompactTokens, formatShortBranch, summarizeWorkerError } = await import('../src/ui/components/swarm/swarm-control-panes.js');
    const { openSwarmMissionControlOverlay } = await import('../src/ui/components/swarm/swarm-mission-control.js');

    assert.equal(formatCompactTokens(0), '0 tok');
    assert.equal(formatCompactTokens(1500), '1.5k tok');
    assert.equal(formatCompactTokens(72079), '72.1k tok');
    assert.equal(formatCompactTokens(1_250_000), '1.25M tok');
    assert.equal(formatShortBranch('matrix/swarm-edab2047-12c6-495f-85ed-36f9401f6835-w-validator'), 'w-validator');

    const err = summarizeWorkerError('openrouter HTTP 402: {"error":{"message":"This request would exceed your available credits"}}');
    assert.ok(err);
    assert.equal(err.hint, 'HTTP 402 · credits');
    assert.match(err.headline, /exceed your available credits/);
    assert.equal(err.hasRaw, true);

    const ctx: any = {
      state: { workspaceId: 'ws-1' }, showToast: () => {},
      invokeIpc: async (ch: string) => {
        if (ch === 'swarm:list') return { swarms: [{
          session: { id: 'sw-1', title: 'Gate', status: 'FAILED', isolationMode: 'worktree', spentUsd: 0.1, budgetUsd: 0.6, spentTokens: 1500 },
          workers: [{ id: 'w-1', swarmId: 'sw-1', name: 'outliers', role: 'coder', status: 'FAILED', editedFiles: [], totalTokens: 1500, costUsd: 0.03, vcsBranch: 'matrix/swarm-edab2047-12c6-495f-85ed-36f9401f6835-w-outliers', error: 'openrouter HTTP 402: {"error":{"message":"In-flight budget exhausted"}}' }],
        }] };
        if (ch === 'swarm:get') return { swarm: null, messages: [] };
        return { ok: true };
      },
    };
    openSwarmMissionControlOverlay({ ctx, swarmId: 'sw-1' });
    await tick();
    assert.equal(env.modalRoot.querySelectorAll('[data-action="mc-close"]').length, 1);
    assert.match(env.modalRoot.textContent, /1\.5k tok/);
    assert.match(env.modalRoot.textContent, /w-outliers/);
    assert.match(env.modalRoot.textContent, /HTTP 402 · credits/);
    assert.match(env.modalRoot.textContent, /In-flight budget exhausted/);
    env.modalRoot.querySelector('[data-action="mc-close"]')!.click();
  } finally { env.restore(); }
});
