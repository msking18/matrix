/**
 * @fileoverview Regression tests for cross-provider sub-agent `apiKeyId` isolation
 * and the minimalist master-detail Review Changes diff modal (`computeDiffStats` + switching + Wrap).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SubAgentManager } from '../src/server/subagents/subagent-manager.ts';
import { computeDiffStats, openTurnReviewDiffModal } from '../src/ui/components/harness/harness-turn-summary-bar.js';

function installMockDom() {
  const prevDoc = globalThis.document;
  const prevWin = (globalThis as unknown as { window: unknown }).window;
  const makeClassList = (el: MockEl) => ({
    add: (...cls: string[]) => {
      const set = new Set((el.className || '').split(/\s+/).filter(Boolean));
      for (const c of cls) set.add(c);
      el.className = [...set].join(' ');
    },
    remove: (...cls: string[]) => {
      const set = new Set((el.className || '').split(/\s+/).filter(Boolean));
      for (const c of cls) set.delete(c);
      el.className = [...set].join(' ');
    },
    toggle: (c: string, force?: boolean) => {
      const set = new Set((el.className || '').split(/\s+/).filter(Boolean));
      const next = force !== undefined ? force : !set.has(c);
      if (next) set.add(c); else set.delete(c);
      el.className = [...set].join(' ');
      return next;
    },
    contains: (c: string) => (el.className || '').split(/\s+/).includes(c),
  });

  type MockEl = {
    tagName: string; className: string; textContent: string; children: MockEl[]; parentNode: MockEl | null;
    attrs: Map<string, string>; listeners: Map<string, Array<(ev: unknown) => void>>; style: Record<string, string>;
    classList: ReturnType<typeof makeClassList>;
    append: (...nodes: Array<MockEl | string>) => void;
    appendChild: (node: MockEl | string) => MockEl | string;
    replaceChildren: (...nodes: Array<MockEl | string>) => void;
    setAttribute: (k: string, v: string) => void;
    getAttribute: (k: string) => string | null;
    addEventListener: (t: string, fn: (ev: unknown) => void) => void;
    click: () => void;
    closest: (sel: string) => MockEl | null;
    querySelector: (sel: string) => MockEl | null;
    remove: () => void;
    focus: () => void;
  };

  const mkEl = (tag: string): MockEl => {
    const el: MockEl = {
      tagName: tag.toUpperCase(), className: '', textContent: '', children: [], parentNode: null,
      attrs: new Map(), listeners: new Map(), style: {},
      classList: null as unknown as ReturnType<typeof makeClassList>,
      append(...nodes) {
        for (const n of nodes) {
          if (typeof n === 'string') el.children.push({ ...mkEl('#text'), textContent: n, parentNode: el });
          else if (n.tagName === '#FRAG') { for (const c of n.children) { c.parentNode = el; el.children.push(c); } }
          else { n.parentNode = el; el.children.push(n); }
        }
      },
      appendChild(n) { el.append(n); return n; },
      replaceChildren(...nodes) { el.children = []; el.append(...nodes); },
      setAttribute(k, v) { el.attrs.set(k, String(v)); if (k === 'class') el.className = String(v); },
      getAttribute(k) { return el.attrs.get(k) ?? null; },
      addEventListener(t, fn) { const arr = el.listeners.get(t) ?? []; arr.push(fn); el.listeners.set(t, arr); },
      click() { for (const fn of el.listeners.get('click') ?? []) fn({ preventDefault() {}, stopPropagation() {} }); },
      closest(sel) {
        const classes = sel.split(',').map((s) => s.trim().replace(/^\./, ''));
        let cur: MockEl | null = el;
        while (cur) {
          if (classes.some((c) => cur!.classList.contains(c))) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      querySelector() { return null; },
      remove() { if (el.parentNode) el.parentNode.children = el.parentNode.children.filter((c) => c !== el); },
      focus() {},
    };
    el.classList = makeClassList(el);
    return el;
  };

  const modalRoot = mkEl('div');
  modalRoot.setAttribute('id', 'modal-root');

  const doc = {
    createElement: (t: string) => mkEl(t),
    createElementNS: (_ns: string, t: string) => mkEl(t),
    createTextNode: (txt: string) => { const n = mkEl('#text'); n.textContent = txt; return n; },
    createDocumentFragment: () => mkEl('#frag'),
    getElementById: (id: string) => (id === 'modal-root' ? modalRoot : null),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  (globalThis as unknown as { document: unknown }).document = doc;
  (globalThis as unknown as { window: unknown }).window = { addEventListener: () => {}, removeEventListener: () => {} };

  const findAll = (root: MockEl, pred: (n: MockEl) => boolean, out: MockEl[] = []): MockEl[] => {
    if (pred(root)) out.push(root);
    for (const c of root.children) findAll(c, pred, out);
    return out;
  };
  const textOf = (root: MockEl): string => root.tagName === '#TEXT' ? root.textContent : root.children.map(textOf).join('');

  return { modalRoot, findAll, textOf, restore: () => { (globalThis as unknown as { document: unknown }).document = prevDoc; (globalThis as unknown as { window: unknown }).window = prevWin; } };
}

describe('MX-136 Fixes: Sub-agent apiKeyId Isolation & Master-Detail Review Diff Modal', () => {
  it('does not leak parent apiKeyId onto a sub-agent resolved to a different provider', async () => {
    const mgr = new SubAgentManager();
    const mkAdapter = () => ({
      chatStream: async function* () { yield { type: 'text' as const, text: 'done' }; },
    });

    const cross = await mgr.spawn({
      task: 'Run on gemini',
      role: 'subagent',
      depth: 0,
      parentTarget: { mode: 'project', projectId: 'p1', nodeId: 'n1', provider: 'openrouter', modelId: 'deepseek/deepseek-v4', apiKeyId: 'key-openrouter-1' },
      rt: null,
      settings: { orchestration: { subAgent: { provider: 'gemini', modelId: 'gemini-3.8-flash' } } },
      signal: new AbortController().signal,
      emitProgress: () => {},
      resolveAdapter: async () => ({ adapter: mkAdapter(), apiKeyId: 'key-gemini-real' }),
      executeTool: async () => ({ output: 'ok' }),
    });
    const crossRun = mgr.get(String(cross.subagentId));
    assert.ok(crossRun);
    assert.equal(crossRun.provider, 'gemini');
    assert.equal(crossRun.apiKeyId, null);

    const same = await mgr.spawn({
      task: 'Run on openrouter',
      role: 'subagent',
      depth: 0,
      parentTarget: { mode: 'project', projectId: 'p1', nodeId: 'n1', provider: 'openrouter', modelId: 'deepseek/deepseek-v4', apiKeyId: 'key-openrouter-1' },
      rt: null,
      settings: { orchestration: { subAgent: { provider: 'openrouter', modelId: 'openai/gpt-4o-mini' } } },
      signal: new AbortController().signal,
      emitProgress: () => {},
      resolveAdapter: async () => ({ adapter: mkAdapter(), apiKeyId: 'key-openrouter-1' }),
      executeTool: async () => ({ output: 'ok' }),
    });
    const sameRun = mgr.get(String(same.subagentId));
    assert.ok(sameRun);
    assert.equal(sameRun.provider, 'openrouter');
    assert.equal(sameRun.apiKeyId, 'key-openrouter-1');
  });

  it('computes unified diff line stats ignoring +++ / --- headers', () => {
    assert.deepEqual(computeDiffStats(''), { added: 0, removed: 0 });
    const diff = '--- a/foo.ts\n+++ b/foo.ts\n@@ -1,2 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 20;\n+const c = 3;';
    assert.deepEqual(computeDiffStats(diff), { added: 2, removed: 1 });
  });

  it('renders master-detail Review Changes modal, switches files, and toggles line wrap', () => {
    const dom = installMockDom();
    try {
      const files = [
        { filePath: 'src/a.ts', edited: true, diffText: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,2 @@\n+lineA1\n+lineA2', ranges: [] },
        { filePath: '.matrix/skills/big/SKILL.md', edited: true, diffText: '--- a/SKILL.md\n+++ b/SKILL.md\n@@ -1,1 +1,1 @@\n-oldBig\n+newBig', ranges: [] },
      ];
      openTurnReviewDiffModal(files, () => {});

      const fileBtns = dom.findAll(dom.modalRoot, (n) => n.classList.contains('review-diff-file-btn'));
      assert.equal(fileBtns.length, 2);
      assert.equal(fileBtns[0]!.classList.contains('is-active'), true);
      assert.match(dom.textOf(fileBtns[0]!), /a\.ts/);
      assert.match(dom.textOf(fileBtns[0]!), /\+2/);

      const getDetail = () => dom.findAll(dom.modalRoot, (n) => n.classList.contains('review-diff-detail'))[0]!;
      assert.match(dom.textOf(getDetail()), /lineA2/);
      assert.doesNotMatch(dom.textOf(getDetail()), /newBig/);

      // Switch to second file
      fileBtns[1]!.click();
      assert.equal(fileBtns[0]!.classList.contains('is-active'), false);
      assert.equal(fileBtns[1]!.classList.contains('is-active'), true);
      assert.match(dom.textOf(getDetail()), /newBig/);

      // Toggle wrap
      const wrapBtn = dom.findAll(getDetail(), (n) => n.tagName === 'BUTTON' && dom.textOf(n) === 'Wrap')[0]!;
      const body = dom.findAll(getDetail(), (n) => n.classList.contains('review-diff-body'))[0]!;
      assert.equal(body.classList.contains('is-wrapped'), false);
      wrapBtn.click();
      assert.equal(body.classList.contains('is-wrapped'), true);
      assert.equal(wrapBtn.getAttribute('aria-pressed'), 'true');
    } finally {
      dom.restore();
    }
  });
});
