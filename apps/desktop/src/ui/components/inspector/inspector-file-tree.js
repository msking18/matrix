/** @fileoverview Lazy-loaded, multi-root collapsible file tree for the right Node Harness Inspector. */
import { h } from '../core/dom.js';
import { icon } from '../core/icon.js';
import { fileExtColorClass } from '../core/code-highlighter.js';
import { openFileViewerModal } from '../modals/file-viewer-modal.js';

export const FILE_STATUS_META = {
  CREATED: { code: 'A', cls: 'is-created', title: 'Created in this chat' },
  EDITED: { code: 'M', cls: 'is-edited', title: 'Modified in this chat' },
  DELETED: { code: 'D', cls: 'is-deleted', title: 'Deleted in this chat' },
  READ: { code: 'R', cls: 'is-read', title: 'Read in this chat' },
  ATTACHED: { code: '·', cls: 'is-attached', title: 'Attached in this chat' },
};

/** Collects ancestor folder paths for every file touched in the active chat. */
export function buildTouchedDirsSet(modifiedFiles) {
  const dirs = new Set();
  for (const fp of modifiedFiles?.keys?.() || []) {
    const parts = String(fp || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
    for (let i = 1; i < parts.length; i += 1) {
      const dir = parts.slice(0, i).join('/');
      if (dir && dir !== '@ext') dirs.add(dir);
    }
  }
  return dirs;
}

/** Builds hover-only `@` mention and Copy Path action buttons for a file or folder row. */
export function buildRowActions(targetPath, isDir, ctx, onMentionPath) {
  const suffix = isDir ? '/' : '';
  const mentionBtn = h('button', {
    className: 'ft-act-btn mx-mono', type: 'button',
    title: `Mention @${targetPath}${suffix} in chat`, 'aria-label': `Mention ${targetPath}`,
    onClick: (ev) => {
      ev.stopPropagation();
      if (onMentionPath) onMentionPath(targetPath, isDir);
      else void navigator.clipboard?.writeText(`@${targetPath}${suffix}`);
      ctx?.showToast?.(onMentionPath ? `Inserted @${targetPath}${suffix}` : `Copied @${targetPath}`);
    },
  }, '@');
  const copyBtn = h('button', {
    className: 'ft-act-btn', type: 'button',
    title: `Copy path: ${targetPath}`, 'aria-label': `Copy path ${targetPath}`,
    onClick: (ev) => {
      ev.stopPropagation();
      void navigator.clipboard?.writeText(targetPath).then(() => ctx?.showToast?.('Copied path')).catch(() => ctx?.showToast?.('Clipboard unavailable', 'error'));
    },
  }, icon('copy', { size: 16 }));
  return h('span', { className: 'ft-row-actions' }, mentionBtn, copyBtn);
}

/** Creates a status marker element (`A` / `M` / `D` / `R`) for a chat-touched file. */
export function buildStatusMark(action) {
  const meta = FILE_STATUS_META[action];
  return meta ? h('span', { className: `ft-status mx-mono ${meta.cls}`, title: meta.title }, meta.code) : null;
}

function renderCompactName(entry) {
  if (!entry.compactLabel) return h('span', { className: 'ft-name' }, entry.name);
  const wrap = h('span', { className: 'ft-name' });
  entry.compactLabel.split(' / ').forEach((seg, idx) => {
    if (idx > 0) wrap.append(h('span', { className: 'ft-sep' }, '/'));
    wrap.append(seg);
  });
  return wrap;
}

/** Mounts the lazy multi-root file tree inside `host` and returns tree controls. */
export function createInspectorFileTree(host, { ctx, modifiedFiles, treeState, onMentionPath, conversationId, onStateChange }) {
  const state = treeState || { expanded: new Set(), cache: new Map(), showHidden: true, initializedRoots: false };
  if (state.showHidden === undefined) state.showHidden = true;
  const touchedDirs = buildTouchedDirsSet(modifiedFiles);
  const treeEl = h('div', { className: 'ft-tree', role: 'tree', 'aria-label': 'Workspace files' });
  let roots = [], rowElements = [], focusedIdx = -1, disposed = false, loadSeq = 0;

  const hasExpandedDirs = () => {
    for (const k of state.expanded) if (roots.length <= 1 || !k.startsWith('root:')) return true;
    return false;
  };
  const isDotPath = (p) => String(p || '').split('/').some((seg) => seg.startsWith('.') && seg !== '@ext');

  const setFocused = (idx) => {
    if (!rowElements.length) return;
    const clamped = Math.max(0, Math.min(rowElements.length - 1, idx));
    rowElements.forEach((el, i) => { el.classList.toggle('is-focused', i === clamped); el.tabIndex = i === clamped ? 0 : -1; });
    focusedIdx = clamped;
    rowElements[clamped]?.focus?.();
  };

  const fetchTree = async (dirPath) => {
    const res = await ctx.invokeIpc('workspace:listTree', { dirPath, showHidden: Boolean(state.showHidden), compact: true, ...(conversationId ? { conversationId } : {}) });
    return { roots: Array.isArray(res?.roots) ? res.roots : [], path: String(res?.path || ''), entries: Array.isArray(res?.entries) ? res.entries : [] };
  };
  const loadDir = async (dirPath) => {
    const key = dirPath || '__root__';
    if (state.cache.has(key)) return state.cache.get(key);
    const norm = await fetchTree(dirPath);
    if (norm.roots.length) roots = norm.roots;
    state.cache.set(key, norm);
    return norm;
  };

  const hasTouchedDescendant = (entry) => {
    const p1 = entry.path, p2 = entry.compactPath || entry.path;
    if (touchedDirs.has(p1) || touchedDirs.has(p2)) return true;
    for (const d of touchedDirs) if (d.startsWith(`${p1}/`) || d.startsWith(`${p2}/`)) return true;
    return false;
  };

  const toggleDir = async (targetPath) => {
    if (state.expanded.has(targetPath)) { state.expanded.delete(targetPath); paint(); return; }
    state.expanded.add(targetPath);
    try { await loadDir(targetPath); } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
    if (!disposed && treeEl.isConnected) paint();
  };

  const renderEntries = (frag, entries, depth, parentKey) => {
    for (const entry of entries || []) {
      const isDir = entry.kind === 'dir';
      const expandPath = isDir ? (entry.compactPath || entry.path) : entry.path;
      const isOpen = isDir && state.expanded.has(expandPath);
      const touchMeta = !isDir ? (modifiedFiles?.get?.(entry.path) || null) : null;
      const guides = Array.from({ length: depth }, () => h('span', { className: 'ft-guide', 'aria-hidden': 'true' }));
      const chev = isDir
        ? h('span', { className: `ft-chev${entry.hasChildren === false ? ' is-empty' : ''}${isOpen ? ' is-open' : ''}`, 'aria-hidden': 'true' },
          entry.hasChildren === false ? null : icon('chevron-right', { size: 16 }))
        : h('span', { className: 'ft-chev is-empty', 'aria-hidden': 'true' });
      const ic = isDir
        ? h('span', { className: 'ft-ic is-dir' }, icon('folder', { size: 16 }))
        : h('span', { className: `ft-ic ${fileExtColorClass(entry.path)}` }, icon('file', { size: 16 }));

      const row = h('div', {
        className: `ft-row${entry.isHidden ? ' is-dim' : ''}`, role: 'treeitem', tabIndex: -1,
        'aria-expanded': isDir ? String(isOpen) : undefined, title: entry.compactPath || entry.path,
        dataset: { path: expandPath, kind: entry.kind, parent: parentKey || '', open: String(isOpen) },
        onClick: () => {
          if (isDir) { void toggleDir(expandPath); return; }
          openFileViewerModal(ctx, { filePath: entry.path, diffText: touchMeta?.diffText || '', initialTab: touchMeta?.diffText ? 'diff' : 'file', isDeleted: touchMeta?.action === 'DELETED', conversationId });
        },
      }, ...guides, chev, ic, renderCompactName(entry),
        isDir && hasTouchedDescendant(entry) ? h('span', { className: 'ft-dir-dot', title: 'Contains files touched in this chat' }) : null,
        touchMeta?.action ? buildStatusMark(touchMeta.action) : null,
        buildRowActions(expandPath, isDir, ctx, onMentionPath));
      frag.append(row);
      rowElements.push(row);

      if (isOpen) {
        const cached = state.cache.get(expandPath);
        if (cached) renderEntries(frag, cached.entries, depth + 1, expandPath);
        else { frag.append(h('div', { className: 'ft-loading mx-mono' }, 'Loading...')); void loadDir(expandPath).then(() => { if (!disposed && treeEl.isConnected) paint(); }).catch(() => {}); }
      }
    }
  };

  const paint = () => {
    const prevPath = focusedIdx >= 0 ? rowElements[focusedIdx]?.dataset?.path : null;
    rowElements = [];
    const frag = document.createDocumentFragment();
    if (roots.length <= 1) {
      const rootData = state.cache.get('__root__');
      if (!rootData?.entries?.length) { treeEl.replaceChildren(h('div', { className: 'ft-empty mx-mono' }, 'Empty workspace directory.')); return; }
      renderEntries(frag, rootData.entries, 0, '');
    } else {
      for (const r of roots) {
        const key = r.prefix || '__root__', rk = `root:${r.id}`, isOpen = state.expanded.has(rk);
        const rootRow = h('div', {
          className: 'ft-row ft-root-hdr', role: 'treeitem', tabIndex: -1, title: r.absPath,
          'aria-expanded': String(isOpen), dataset: { path: rk, kind: 'dir', rootPrefix: r.prefix, open: String(isOpen) },
          onClick: () => {
            if (state.expanded.has(rk)) state.expanded.delete(rk);
            else { state.expanded.add(rk); if (!state.cache.has(key)) void loadDir(r.prefix).then(() => { if (!disposed && treeEl.isConnected) paint(); }).catch(() => {}); }
            paint();
          },
        },
          h('span', { className: `ft-chev${isOpen ? ' is-open' : ''}`, 'aria-hidden': 'true' }, icon('chevron-right', { size: 16 })),
          h('span', { className: 'ft-ic is-dir' }, icon('folder', { size: 16 })),
          h('span', { className: 'ft-name' }, r.label),
          r.isExternal ? h('span', { className: 'ft-root-tag mx-mono' }, 'EXT') : null,
          r.prefix ? buildRowActions(r.prefix, true, ctx, onMentionPath) : null);
        frag.append(rootRow);
        rowElements.push(rootRow);
        if (isOpen) {
          const cached = state.cache.get(key);
          if (cached?.entries?.length) renderEntries(frag, cached.entries, 1, rk);
          else if (cached) frag.append(h('div', { className: 'ft-empty mx-mono' }, 'Empty folder.'));
          else { frag.append(h('div', { className: 'ft-loading mx-mono' }, 'Loading...')); void loadDir(r.prefix).then(() => { if (!disposed && treeEl.isConnected) paint(); }).catch(() => {}); }
        }
      }
    }
    treeEl.replaceChildren(frag);
    if (prevPath) { const nextIdx = rowElements.findIndex((el) => el.dataset.path === prevPath); focusedIdx = nextIdx >= 0 ? nextIdx : -1; }
    if (rowElements.length) rowElements[Math.max(0, focusedIdx)].tabIndex = 0;
    onStateChange?.();
  };

  treeEl.addEventListener('keydown', (ev) => {
    if (!rowElements.length) return;
    const cur = rowElements[Math.max(0, focusedIdx)];
    if (ev.key === 'ArrowDown') { ev.preventDefault(); setFocused(focusedIdx + 1); }
    else if (ev.key === 'ArrowUp') { ev.preventDefault(); setFocused(focusedIdx - 1); }
    else if (ev.key === 'ArrowRight' && cur?.dataset?.kind === 'dir') { ev.preventDefault(); if (cur.dataset.open !== 'true') cur.click(); else setFocused(focusedIdx + 1); }
    else if (ev.key === 'ArrowLeft' && cur) {
      ev.preventDefault();
      if (cur.dataset.kind === 'dir' && cur.dataset.open === 'true') cur.click();
      else if (cur.dataset.parent) { const pIdx = rowElements.findIndex((el) => el.dataset.path === cur.dataset.parent); if (pIdx >= 0) setFocused(pIdx); }
    } else if (ev.key === 'Enter' && cur) { ev.preventDefault(); cur.click(); }
  });

  const refresh = async () => {
    treeEl.replaceChildren(h('div', { className: 'ft-loading mx-mono' }, 'Loading workspace...'));
    try {
      const rootData = await loadDir('');
      if (disposed || !treeEl.isConnected) return;
      roots = rootData.roots || [];
      if (roots.length > 1 && !state.initializedRoots) {
        state.initializedRoots = true;
        for (const r of roots) state.expanded.add(`root:${r.id}`);
        await Promise.all(roots.filter((r) => r.prefix).map((r) => loadDir(r.prefix).catch(() => null)));
      }
      if (!disposed && treeEl.isConnected) paint();
    } catch (err) {
      if (!disposed && treeEl.isConnected) treeEl.replaceChildren(h('div', { className: 'badge badge-danger' }, err instanceof Error ? err.message : String(err)));
    }
  };

  const reload = async () => {
    const seq = ++loadSeq;
    const nextCache = new Map();
    try {
      const rootData = await fetchTree('');
      if (seq !== loadSeq || disposed || !treeEl.isConnected) return;
      const nextRoots = rootData.roots || [];
      nextCache.set('__root__', rootData);
      const targets = new Set();
      for (const r of nextRoots) if (r.prefix) targets.add(r.prefix);
      for (const k of state.expanded) {
        if (k.startsWith('root:')) continue;
        if (!state.showHidden && isDotPath(k)) continue;
        targets.add(k);
      }
      await Promise.all([...targets].map(async (p) => {
        try { nextCache.set(p, await fetchTree(p)); } catch { /* ignore hidden/removed paths */ }
      }));
      if (seq !== loadSeq || disposed || !treeEl.isConnected) return;
      if (nextRoots.length) roots = nextRoots;
      state.cache.clear();
      for (const [k, v] of nextCache) state.cache.set(k, v);
      paint();
    } catch (err) {
      if (seq === loadSeq && !disposed && treeEl.isConnected) treeEl.replaceChildren(h('div', { className: 'badge badge-danger' }, err instanceof Error ? err.message : String(err)));
    }
  };
  const expandAll = async () => {
    const seq = ++loadSeq, MAX_DEPTH = 3, MAX_DIRS = 40, queue = [];
    const seeds = roots.length > 1 ? roots.map((r) => ({ key: r.prefix || '__root__', p: r.prefix, d: 0 })) : [{ key: '__root__', p: '', d: 0 }];
    for (const s of seeds) {
      if (roots.length > 1) state.expanded.add(`root:${roots.find((r) => (r.prefix || '__root__') === s.key)?.id || 'root'}`);
      queue.push(s);
    }
    let visited = 0;
    while (queue.length && visited < MAX_DIRS && !disposed && seq === loadSeq) {
      const { p, d } = queue.shift();
      let data;
      try { data = await loadDir(p); } catch { continue; }
      if (d >= MAX_DEPTH) continue;
      for (const entry of data.entries || []) {
        if (entry.kind !== 'dir' || entry.hasChildren === false || visited >= MAX_DIRS) continue;
        const target = entry.compactPath || entry.path;
        state.expanded.add(target);
        visited += 1;
        queue.push({ p: target, d: d + 1 });
      }
    }
    if (seq === loadSeq && !disposed && treeEl.isConnected) paint();
  };
  const collapseAll = () => { loadSeq += 1; state.expanded.clear(); if (roots.length > 1) state.expanded.add(`root:${roots[0].id}`); paint(); };
  const toggleExpandAll = () => (hasExpandedDirs() ? (collapseAll(), Promise.resolve()) : expandAll());
  host.replaceChildren(treeEl);
  void refresh();
  return { expandAll, collapseAll, toggleExpandAll, hasExpandedDirs, reload, refresh, dispose: () => { disposed = true; loadSeq += 1; } };
}
