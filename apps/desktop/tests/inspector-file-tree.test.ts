/**
 * @fileoverview Tests for lazy multi-folder workspace tree listing, `.matrix/` visibility rules,
 * single-child folder compaction, external folder roots, contained `.matrix/` reads, and touched-dir propagation.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { listWorkspaceTree } from '../src/server/workspace/workspace-tree.helper.ts';
import { readContainedWorkspaceFile } from '../src/server/workspace/workspace-read-file.helper.ts';
import { buildTouchedDirsSet, createInspectorFileTree } from '../src/ui/components/inspector/inspector-file-tree.js';

function withTempDirs(fn: (wsDir: string, extDir: string) => void): void {
  const base = mkdtempSync(join(tmpdir(), 'mtx-tree-'));
  const wsDir = join(base, 'repo');
  const extDir = join(base, 'shared-lib');
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(extDir, { recursive: true });
  try {
    fn(wsDir, extDir);
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

describe('Inspector File Tree & multi-folder explorer', () => {
  it('shows dotfiles (including .matrix/) by default and hides all dotfiles when showHidden is false', () => {
    withTempDirs((wsDir) => {
      mkdirSync(join(wsDir, '.git'));
      mkdirSync(join(wsDir, 'node_modules'));
      mkdirSync(join(wsDir, '.matrix', 'rules'), { recursive: true });
      mkdirSync(join(wsDir, '.matrix', 'checkpoints'), { recursive: true });
      writeFileSync(join(wsDir, '.matrix', 'settings.json'), '{}', 'utf8');
      writeFileSync(join(wsDir, '.matrix', 'matrix.db'), 'sqlite', 'utf8');
      writeFileSync(join(wsDir, '.matrix', 'rules', 'style.md'), '# Style', 'utf8');
      writeFileSync(join(wsDir, '.hidden'), 'secret', 'utf8');
      writeFileSync(join(wsDir, '.env'), 'KEY=val', 'utf8');
      writeFileSync(join(wsDir, 'README.md'), '# Hello', 'utf8');

      // Default (showHidden omitted / true): dotfiles & .matrix visible; .git, node_modules, matrix.db, checkpoints excluded
      const top = listWorkspaceTree(wsDir);
      const topNames = top.entries.map((e) => e.name);
      assert.ok(topNames.includes('.matrix'), '.matrix must be visible by default');
      assert.ok(topNames.includes('.hidden'), '.hidden must be visible by default');
      assert.ok(topNames.includes('.env'), '.env must be visible in tree by default');
      assert.ok(topNames.includes('README.md'));
      assert.ok(!topNames.includes('.git'));
      assert.ok(!topNames.includes('node_modules'));
      assert.equal(top.entries.find((e) => e.name === '.matrix')?.isHidden, undefined);
      assert.equal(top.entries.find((e) => e.name === '.hidden')?.isHidden, true);
      assert.equal(top.entries.find((e) => e.name === '.env')?.isHidden, true);

      // Inside .matrix: rules/ and settings.json visible; matrix.db and checkpoints hidden
      const matrixDir = listWorkspaceTree(wsDir, { dirPath: '.matrix' });
      const matrixNames = matrixDir.entries.map((e) => e.name);
      assert.ok(matrixNames.includes('rules'));
      assert.ok(matrixNames.includes('settings.json'));
      assert.ok(!matrixNames.includes('matrix.db'));
      assert.ok(!matrixNames.includes('checkpoints'));

      // showHidden: false hides all dotfiles including .matrix
      const noDots = listWorkspaceTree(wsDir, { showHidden: false });
      const noDotNames = noDots.entries.map((e) => e.name);
      assert.ok(noDotNames.includes('README.md'));
      assert.ok(!noDotNames.includes('.matrix'));
      assert.ok(!noDotNames.includes('.hidden'));
      assert.ok(!noDotNames.includes('.env'));
      assert.ok(!noDotNames.includes('.git'));
      assert.ok(!noDotNames.includes('node_modules'));
    });
  });

  it('compacts single-child directory chains and rejects path traversal', () => {
    withTempDirs((wsDir) => {
      mkdirSync(join(wsDir, 'a', 'b', 'c'), { recursive: true });
      writeFileSync(join(wsDir, 'a', 'b', 'c', 'index.ts'), 'export {};', 'utf8');

      const top = listWorkspaceTree(wsDir, { compact: true });
      const aEntry = top.entries.find((e) => e.name === 'a');
      assert.ok(aEntry);
      assert.equal(aEntry.compactLabel, 'a / b / c');
      assert.equal(aEntry.compactPath, 'a/b/c');
      assert.equal(aEntry.hasChildren, true);

      const leaf = listWorkspaceTree(wsDir, { dirPath: 'a/b/c' });
      assert.deepEqual(leaf.entries.map((e) => e.path), ['a/b/c/index.ts']);

      assert.throws(() => listWorkspaceTree(wsDir, { dirPath: '../outside' }), /escapes root/i);
    });
  });

  it('surfaces attached external folders as roots and lists their contents under @ext/<tag>', () => {
    withTempDirs((wsDir, extDir) => {
      writeFileSync(join(wsDir, 'app.ts'), 'console.log(1);', 'utf8');
      mkdirSync(join(extDir, 'lib'), { recursive: true });
      writeFileSync(join(extDir, 'lib', 'util.ts'), 'export const x = 1;', 'utf8');

      const folders = { includedSubdirs: [], excludedSubdirs: [], externalFolders: [extDir] };
      const rootRes = listWorkspaceTree(wsDir, {}, folders);
      assert.equal(rootRes.roots.length, 2);
      assert.equal(rootRes.roots[0]?.isExternal, false);
      assert.equal(rootRes.roots[1]?.isExternal, true);
      assert.equal(rootRes.roots[1]?.prefix, '@ext/shared-lib');

      const extRes = listWorkspaceTree(wsDir, { dirPath: '@ext/shared-lib' }, folders);
      assert.equal(extRes.entries.length, 1);
      assert.equal(extRes.entries[0]?.path, '@ext/shared-lib/lib');

      const extSub = listWorkspaceTree(wsDir, { dirPath: '@ext/shared-lib/lib' }, folders);
      assert.equal(extSub.entries[0]?.path, '@ext/shared-lib/lib/util.ts');
    });
  });

  it('allows previewing .matrix/ text configs/rules while blocking matrix.db, checkpoints, .env, and .git', () => {
    withTempDirs((wsDir) => {
      mkdirSync(join(wsDir, '.matrix', 'rules'), { recursive: true });
      mkdirSync(join(wsDir, '.matrix', 'checkpoints'), { recursive: true });
      mkdirSync(join(wsDir, '.git'), { recursive: true });
      writeFileSync(join(wsDir, '.matrix', 'rules', 'test.md'), '# Rule', 'utf8');
      writeFileSync(join(wsDir, '.matrix', 'settings.json'), '{"ok":true}', 'utf8');
      writeFileSync(join(wsDir, '.matrix', 'matrix.db'), 'db-bytes', 'utf8');
      writeFileSync(join(wsDir, '.matrix', 'checkpoints', 'cp1'), 'cp', 'utf8');
      writeFileSync(join(wsDir, '.env'), 'SECRET=1', 'utf8');
      writeFileSync(join(wsDir, '.git', 'config'), '[core]', 'utf8');

      assert.equal(readContainedWorkspaceFile(wsDir, '.matrix/rules/test.md').content, '# Rule');
      assert.equal(readContainedWorkspaceFile(wsDir, '.matrix/settings.json').content, '{"ok":true}');
      assert.throws(() => readContainedWorkspaceFile(wsDir, '.matrix/matrix.db'), /ignored directory/i);
      assert.throws(() => readContainedWorkspaceFile(wsDir, '.matrix/checkpoints/cp1'), /ignored directory/i);
      assert.throws(() => readContainedWorkspaceFile(wsDir, '.env'), /protected path/i);
      assert.throws(() => readContainedWorkspaceFile(wsDir, '.git/config'), /ignored directory/i);
    });
  });

  it('propagates touched ancestor directories for primary and @ext/ files', () => {
    const map = new Map([
      ['src/a/b.ts', { action: 'EDITED' }],
      ['@ext/shared/lib/x.ts', { action: 'CREATED' }],
    ]);
    const dirs = buildTouchedDirsSet(map);
    assert.ok(dirs.has('src'));
    assert.ok(dirs.has('src/a'));
    assert.ok(!dirs.has('@ext'));
    assert.ok(dirs.has('@ext/shared'));
    assert.ok(dirs.has('@ext/shared/lib'));
  });

  it('toggles expand/collapse all and reloads dotfiles atomically without stale Loading nodes', async () => {
    const prevDoc = globalThis.document;
    const mk = (tag: string): any => {
      const el: any = {
        tagName: tag.toUpperCase(), className: '', textContent: '', title: '', tabIndex: -1,
        children: [], parentNode: null, dataset: {}, attrs: new Map(), listeners: new Map(),
        classList: {
          add: (...c: string[]) => { el.className = [...new Set([...el.className.split(/\s+/).filter(Boolean), ...c])].join(' '); },
          remove: (...c: string[]) => { el.className = el.className.split(/\s+/).filter((x: string) => x && !c.includes(x)).join(' '); },
          toggle: (c: string, f?: boolean) => { const has = el.classList.contains(c); const next = f ?? !has; next ? el.classList.add(c) : el.classList.remove(c); return next; },
          contains: (c: string) => el.className.split(/\s+/).includes(c),
        },
        get isConnected() { return true; },
        append: (...nodes: any[]) => { for (const n of nodes) if (n != null && n !== false) el.children.push(typeof n === 'string' ? Object.assign(mk('#text'), { textContent: n }) : n); },
        replaceChildren: (...nodes: any[]) => { el.children = []; el.append(...nodes); },
        setAttribute: (k: string, v: string) => { el.attrs.set(k, String(v)); if (k === 'class') el.className = String(v); },
        addEventListener: (t: string, fn: any) => { const a = el.listeners.get(t) ?? []; a.push(fn); el.listeners.set(t, a); },
        focus: () => {},
      };
      return el;
    };
    (globalThis as any).document = { createElement: mk, createElementNS: (_ns: string, t: string) => mk(t), createDocumentFragment: () => mk('#frag'), createTextNode: (t: string) => Object.assign(mk('#text'), { textContent: t }) };
    try {
      const host = mk('div');
      const state = { expanded: new Set<string>(), cache: new Map(), showHidden: true, initializedRoots: false };
      let changes = 0;
      const ctx = {
        invokeIpc: async (_ch: string, req: { dirPath?: string; showHidden?: boolean }) => {
          if (req.dirPath === 'src') return { roots: [{ id: 'root', label: 'repo', prefix: '', isExternal: false, absPath: '/repo' }], path: 'src', entries: [{ name: 'a.ts', path: 'src/a.ts', kind: 'file' }] };
          if (req.dirPath === '.matrix') return { roots: [], path: '.matrix', entries: [{ name: 'rules', path: '.matrix/rules', kind: 'dir', hasChildren: false }] };
          const entries = req.showHidden
            ? [{ name: '.matrix', path: '.matrix', kind: 'dir', hasChildren: true }, { name: 'src', path: 'src', kind: 'dir', hasChildren: true }]
            : [{ name: 'src', path: 'src', kind: 'dir', hasChildren: true }];
          return { roots: [{ id: 'root', label: 'repo', prefix: '', isExternal: false, absPath: '/repo' }], path: '', entries };
        },
      };
      const tree = createInspectorFileTree(host, { ctx, modifiedFiles: new Map(), treeState: state, onStateChange: () => { changes += 1; } });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(tree.hasExpandedDirs(), false);
      await tree.toggleExpandAll();
      assert.equal(tree.hasExpandedDirs(), true);
      assert.ok(changes >= 2);
      state.showHidden = false;
      await tree.reload();
      const rootEntries = state.cache.get('__root__').entries.map((e: any) => e.name);
      assert.deepEqual(rootEntries, ['src']);
      const treeKids = host.children[0].children;
      assert.ok(!treeKids.some((c: any) => c.className === 'ft-loading mx-mono'));
      await tree.toggleExpandAll();
      assert.equal(tree.hasExpandedDirs(), false);
      tree.dispose();
    } finally {
      globalThis.document = prevDoc;
    }
  });
});
