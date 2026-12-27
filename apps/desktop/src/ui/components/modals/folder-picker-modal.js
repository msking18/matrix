/** @fileoverview Dual-mode OS & In-App directory browser modal and input browse helper (ADR D14). */

let activePickerClose = null;
const el = (tag, cls, text, props, style) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (style) Object.assign(n.style, style);
  return n;
};

function buildSegments(dirPath) {
  const raw = String(dirPath || '').trim();
  if (!raw) return [];
  const win = raw.match(/^([A-Za-z]:)(?:[\\/](.*))?$/);
  if (win) {
    let acc = `${win[1]}\\`;
    const out = [{ label: win[1], path: acc }];
    for (const p of (win[2] || '').split(/[\\/]+/).filter(Boolean)) {
      acc = acc.endsWith('\\') ? `${acc}${p}` : `${acc}\\${p}`;
      out.push({ label: p, path: acc });
    }
    return out;
  }
  let acc = '';
  return [{ label: '/', path: '/' }, ...raw.split('/').filter(Boolean).map((p) => ({ label: p, path: (acc += `/${p}`) }))];
}

/** Opens the Warm Obsidian Glass In-App Directory Browser modal inside `#modal-root`. */
export function openInAppDirectoryBrowser(ctx, opts = {}) {
  const { initialPath, title, onSelect, onClose } = opts;
  const root = document.getElementById('modal-root');
  if (!root) return;
  if (activePickerClose) activePickerClose();

  const bd = el('div', 'modal-backdrop', null, null, { zIndex: 'calc(var(--mx-z-modal, 200) + 20)' });
  const dlg = el('div', 'modal-dialog', null, { role: 'dialog', tabIndex: -1 }, { width: 'min(640px, 100%)' });
  dlg.setAttribute('aria-modal', 'true');
  dlg.setAttribute('aria-labelledby', 'folder-picker-title');

  const closeBtn = el('button', 'modal-close', '×', { type: 'button', ariaLabel: 'Close' });
  closeBtn.setAttribute('aria-label', 'Close');
  const head = el('div', 'modal-head');
  head.append(el('h3', null, title || 'Browse Directory', { id: 'folder-picker-title' }), closeBtn);

  const body = el('div', 'modal-body');
  const rootsRow = el('div', null, null, null, { display: 'flex', flexWrap: 'wrap', gap: '6px' });
  const navRow = el('div', null, null, null, { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' });
  const upBtn = el('button', 'btn btn-sm', '↑ Up', { type: 'button', disabled: true });
  const hiddenCb = el('input', null, null, { type: 'checkbox', checked: false });
  const hiddenLbl = el('label', 'toggle-row', null, null, { cursor: 'pointer', padding: '4px 9px', fontSize: '11.5px' });
  hiddenLbl.append(el('span', 'mono', 'Show hidden'), hiddenCb);
  navRow.append(upBtn, hiddenLbl);

  const crumbsRow = el('div', null, null, null, { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px', padding: '6px 9px', borderRadius: '6px', background: 'var(--mx-canvas)', border: '1px solid var(--mx-line-subtle)' });
  const listBox = el('div', null, null, null, { display: 'flex', flexDirection: 'column', gap: '4px', maxHeight: '240px', minHeight: '140px', overflowY: 'auto', padding: '6px', borderRadius: '8px', background: 'var(--mx-panel)', border: '1px solid var(--mx-line-subtle)' });

  const mkForm = el('form', null, null, null, { display: 'flex', alignItems: 'center', gap: '6px' });
  const mkInput = el('input', 'input mono', null, { type: 'text', placeholder: 'New folder name...' }, { flex: '1 1 auto', minWidth: '0', fontSize: '12px' });
  const mkBtn = el('button', 'btn btn-sm', '+ New Folder', { type: 'submit' });
  mkForm.append(mkInput, mkBtn);

  const currentLbl = el('div', 'mono secondary', 'Loading...', null, { fontSize: '11px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: '1 1 auto', minWidth: '0' });
  const cancelBtn = el('button', 'btn btn-ghost', 'Cancel', { type: 'button' });
  const selectBtn = el('button', 'btn btn-primary', 'Select Current Folder', { type: 'button', disabled: true });
  const footer = el('div', 'modal-actions', null, null, { justifyContent: 'space-between', paddingTop: '6px', borderTop: '1px solid var(--mx-line-subtle)' });
  const footBtns = el('div', null, null, null, { display: 'flex', gap: '8px', flexShrink: '0' });
  footBtns.append(cancelBtn, selectBtn); footer.append(currentLbl, footBtns);
  body.append(rootsRow, navRow, crumbsRow, listBox, mkForm, footer);
  dlg.append(head, body); bd.append(dlg);

  let currentPath = '', parentPath = null, loading = false;
  const close = () => { window.removeEventListener('keydown', onKey, true); if (activePickerClose === close) activePickerClose = null; bd.remove(); onClose?.(); };
  const onKey = (ev) => { if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); ev.stopImmediatePropagation(); close(); } };
  activePickerClose = close;
  closeBtn.addEventListener('click', close); cancelBtn.addEventListener('click', close);
  bd.addEventListener('click', (ev) => { if (ev.target === bd) close(); });
  window.addEventListener('keydown', onKey, true);

  const renderListing = (res) => {
    currentPath = res.currentPath || ''; parentPath = res.parentPath ?? null;
    upBtn.disabled = !parentPath; selectBtn.disabled = !currentPath;
    currentLbl.textContent = currentPath || 'Select a directory'; currentLbl.title = currentPath;

    rootsRow.replaceChildren();
    for (const r of res.roots || []) {
      const rb = el('button', `protocol-pill${currentPath.toLowerCase() === String(r).toLowerCase() ? ' is-active' : ''}`, r, { type: 'button', title: r });
      rb.addEventListener('click', () => { void loadDir(r); });
      rootsRow.append(rb);
    }

    crumbsRow.replaceChildren();
    const segs = buildSegments(currentPath);
    segs.forEach((seg, idx) => {
      if (idx > 0 && segs[idx - 1].label !== '/') crumbsRow.append(el('span', 'muted mono', '/', null, { fontSize: '11px' }));
      const cb = el('button', 'btn btn-sm btn-ghost mono', seg.label, { type: 'button', title: seg.path }, { padding: '2px 6px', fontSize: '11px', color: idx === segs.length - 1 ? 'var(--mx-ink-1)' : 'var(--mx-ink-2)' });
      cb.addEventListener('click', () => { void loadDir(seg.path); });
      crumbsRow.append(cb);
    });

    listBox.replaceChildren();
    const entries = [...(res.entries || [])].sort((a, b) => a.name.localeCompare(b.name));
    if (!entries.length) {
      listBox.append(el('div', 'muted mono', 'No subdirectories in this folder.', null, { padding: '16px', textAlign: 'center', fontSize: '11.5px' }));
      return;
    }
    for (const entry of entries) {
      const row = el('button', 'recent-item', null, { type: 'button', title: entry.path }, { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' });
      row.append(el('span', 'mono', `▸ ${entry.name}`, null, { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: '0' }));
      if (entry.isGitRepo) row.append(el('span', 'badge badge-openai mono', 'git', null, { fontSize: '9.5px', padding: '1px 6px' }));
      const openEntry = () => { void loadDir(entry.path); };
      row.addEventListener('click', openEntry); row.addEventListener('dblclick', openEntry);
      listBox.append(row);
    }
  };

  const loadDir = async (dirPath, allowFallback = false) => {
    if (loading) return;
    loading = true;
    listBox.replaceChildren(el('div', 'muted mono', 'Loading directories...', null, { padding: '16px', textAlign: 'center', fontSize: '11.5px' }));
    try {
      const res = await ctx.invokeIpc('workspace:listDir', { dirPath: dirPath || undefined, includeHidden: hiddenCb.checked });
      loading = false; renderListing(res);
    } catch (err) {
      loading = false;
      if (allowFallback && dirPath) { await loadDir(undefined, false); return; }
      const msg = err instanceof Error ? err.message : String(err);
      ctx?.showToast?.(msg, 'error');
      listBox.replaceChildren(el('div', 'muted mono', msg, null, { padding: '16px', textAlign: 'center', fontSize: '11.5px', color: 'var(--mx-danger)' }));
    }
  };

  upBtn.addEventListener('click', () => { if (parentPath) void loadDir(parentPath); });
  hiddenCb.addEventListener('change', () => { void loadDir(currentPath || undefined); });
  selectBtn.addEventListener('click', () => { if (!currentPath) return; const picked = currentPath; onSelect?.(picked); close(); });
  mkForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const name = mkInput.value.trim();
    if (!name || !currentPath) return;
    mkBtn.disabled = true;
    try {
      const created = await ctx.invokeIpc('workspace:createDir', { parentPath: currentPath, name });
      mkInput.value = ''; ctx?.showToast?.(`Created folder "${created.name}"`);
      await loadDir(created.createdPath);
    } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
    finally { if (mkBtn.isConnected) mkBtn.disabled = false; }
  });

  root.appendChild(bd); dlg.focus();
  void loadDir(initialPath, true);
}

/** Wraps `inputEl` in `.browse-row` with OS `Browse…` and In-App `Tree` directory buttons. */
export function attachBrowseButton(ctx, inputEl, { title, onSelect } = {}) {
  const row = el('div', 'browse-row', null, null, { display: 'flex', alignItems: 'center', gap: '6px', width: '100%' });
  if (inputEl.parentNode) inputEl.parentNode.insertBefore(row, inputEl);
  Object.assign(inputEl.style, { flex: '1 1 auto', minWidth: '0' });

  const applyPicked = (picked) => { inputEl.value = picked; inputEl.dispatchEvent(new Event('input', { bubbles: true })); onSelect?.(picked); };
  const openTree = () => openInAppDirectoryBrowser(ctx, { initialPath: inputEl.value.trim() || undefined, title, onSelect: applyPicked });
  const browseBtn = el('button', 'btn btn-sm', 'Browse…', { type: 'button' });
  const treeBtn = el('button', 'btn btn-sm', 'Tree', { type: 'button', title: 'In-App Directory Browser' });
  browseBtn.addEventListener('click', async () => {
    browseBtn.disabled = true;
    try {
      const res = await ctx.invokeIpc('dialog:pickFolder', { title, defaultPath: inputEl.value.trim() || undefined });
      if (res?.path) applyPicked(res.path); else if (res?.fallbackRequired) openTree();
    } catch { openTree(); }
    finally { if (browseBtn.isConnected) browseBtn.disabled = false; }
  });
  treeBtn.addEventListener('click', openTree);
  row.append(inputEl, browseBtn, treeBtn);
  return row;
}

/** Picks a folder using the native OS dialog, falling back to the In-App Directory Browser when needed. */
export async function pickFolderWithFallback(ctx, { title, defaultPath } = {}) {
  const openTree = () => new Promise((resolve) => {
    let settled = false;
    const finish = (val) => { if (!settled) { settled = true; resolve(val); } };
    openInAppDirectoryBrowser(ctx, {
      initialPath: defaultPath || undefined,
      title,
      onSelect: (picked) => finish(picked || null),
      onClose: () => finish(null),
    });
  });
  try {
    const res = await ctx.invokeIpc('dialog:pickFolder', { title, defaultPath: defaultPath || undefined });
    if (res?.path) return res.path;
    if (res?.cancelled && !res?.fallbackRequired) return null;
    return openTree();
  } catch {
    return openTree();
  }
}
