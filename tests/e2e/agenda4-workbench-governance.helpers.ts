/** @fileoverview Minimal DOM shim & SSE/IPC helpers for `agenda4-workbench-governance.e2e.test.ts`. */

export class MockDomNode {
  tagName: string;
  children: MockDomNode[] = [];
  className = '';
  textContent = '';
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 400;
  offsetTop = 0;
  listeners = new Map<string, Array<(ev: unknown) => void>>();
  classList = {
    add: (...cls: string[]) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); cls.forEach((c) => s.add(c)); this.className = [...s].join(' '); },
    remove: (...cls: string[]) => { const r = new Set(cls); this.className = this.className.split(/\s+/).filter((c) => c && !r.has(c)).join(' '); },
    toggle: (cls: string, force?: boolean) => {
      const has = this.className.split(/\s+/).includes(cls);
      const want = force === undefined ? !has : Boolean(force);
      if (want) this.classList.add(cls); else this.classList.remove(cls);
      return want;
    },
    contains: (cls: string) => this.className.split(/\s+/).includes(cls),
  };

  constructor(tag: string) { this.tagName = tag; }
  append(...ns: Array<MockDomNode | string>) {
    for (const n of ns) {
      if (typeof n === 'string') this.children.push(MockDomNode.text(n));
      else if (n.tagName === '#fragment') this.children.push(...n.children);
      else this.children.push(n);
    }
  }
  replaceChildren(...ns: Array<MockDomNode | string>) { this.children = []; this.append(...ns); }
  addEventListener(t: string, fn: (ev: unknown) => void) { const l = this.listeners.get(t) ?? []; l.push(fn); this.listeners.set(t, l); }
  removeEventListener(t: string, fn: (ev: unknown) => void) { this.listeners.set(t, (this.listeners.get(t) ?? []).filter((f) => f !== fn)); }
  dispatch(t: string) { for (const fn of this.listeners.get(t) ?? []) fn({ type: t }); }
  setAttribute() {}
  querySelectorAll(sel: string): MockDomNode[] {
    const out: MockDomNode[] = [];
    const wantUser = sel.includes('.is-user');
    const walk = (n: MockDomNode) => {
      for (const c of n.children) {
        if (wantUser && c.tagName === 'ARTICLE' && c.classList.contains('is-user')) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel: string): MockDomNode | null {
    if (sel.includes('.badge:nth-child(3)')) return this.children.find((c) => c.classList.contains('harness-turn-meta'))?.children[0]?.children[2] ?? null;
    return null;
  }
  static text(t: string) { const n = new MockDomNode('#text'); n.textContent = String(t); return n; }
}

export function installMockDom(): { createFragment: () => MockDomNode } {
  const g = globalThis as unknown as { document?: unknown };
  g.document = {
    createElement: (tag: string) => new MockDomNode(tag.toUpperCase()),
    createTextNode: (t: string) => MockDomNode.text(t),
    createDocumentFragment: () => new MockDomNode('#fragment'),
  };
  return { createFragment: () => new MockDomNode('#fragment') };
}

export function collectTextTokens(node: MockDomNode, out: Array<{ parent: string; text: string }> = []): Array<{ parent: string; text: string }> {
  const parentTag = (node as unknown as { _p?: string })._p || 'ROOT';
  if (node.tagName === '#text') {
    if (parentTag !== 'CODE' && parentTag !== 'PRE' && /(?:^|\s)#{1,6}\s|\*\*|__|~~|`/.test(node.textContent)) out.push({ parent: parentTag, text: node.textContent });
  }
  for (const c of node.children) {
    (c as unknown as { _p?: string })._p = node.tagName;
    collectTextTokens(c, out);
  }
  return out;
}

export const ndjson = (objs: unknown[]): Response => new Response(
  new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(`${objs.map((o) => JSON.stringify(o)).join('\n')}\n`)); c.close(); } }),
  { status: 200, headers: { 'content-type': 'application/x-ndjson' } },
);
