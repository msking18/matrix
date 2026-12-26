/** @fileoverview Instant searchable Workspace Quick Switcher modal. */
import { mountModal } from './workspace-modals.js';

const el = (tag, cls, text, props) => Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text != null ? { textContent: String(text) } : {}, props || {});
const baseName = (dir) => String(dir || '').split(/[\\/]/).filter(Boolean).pop() || String(dir || '');

/** Opens the instant, keyboard-navigable Workspace Quick Switcher modal. */
export function openWorkspaceSwitcherModal(ctx, onOpenAdd) {
  let disposed = false;
  mountModal('Switch Workspace', false, (body, close) => {
    const searchIn = el('input', 'input ws-switcher-search', null, { type: 'text', placeholder: 'Search open & saved projects…', autocomplete: 'off' });
    const listWrap = el('div', 'ws-switcher-list');
    const footer = el('div', 'modal-actions', null);
    footer.style.justifyContent = 'space-between';
    const hint = el('span', 'muted mono', '↑↓ navigate · Enter switch · Esc close');
    hint.style.fontSize = '11px';
    const addBtn = el('button', 'btn btn-sm btn-primary', '+ Add or Create Project…', { type: 'button' });
    addBtn.addEventListener('click', () => {
      disposed = true;
      close();
      if (typeof onOpenAdd === 'function') onOpenAdd();
      else void import('./add-project-modal.js').then((m) => m.openAddProjectModal(ctx));
    });
    footer.append(hint, addBtn);
    body.append(searchIn, listWrap, footer);

    const openList = Array.isArray(ctx?.state?.openWorkspaces) ? ctx.state.openWorkspaces : [];
    const recentDirs = Array.isArray(ctx?.state?.recentWorkspaces) ? ctx.state.recentWorkspaces : [];
    let registryItems = [];
    let selectedIdx = 0;

    const pickTarget = async (dirOrId) => {
      disposed = true;
      close();
      if (typeof ctx?.switchWorkspace === 'function') await ctx.switchWorkspace(dirOrId);
    };

    const buildEntries = (query) => {
      const q = String(query || '').trim().toLowerCase();
      const seen = new Set();
      const openEntries = [];
      for (const w of openList) {
        const dir = w.workspaceDir || w.workspaceId || '';
        seen.add(dir.toLowerCase());
        const name = w.workspaceName || baseName(dir);
        if (q && !name.toLowerCase().includes(q) && !dir.toLowerCase().includes(q)) continue;
        const active = (ctx?.state?.workspaceId && w.workspaceId === ctx.state.workspaceId)
          || (ctx?.state?.workspaceDir && w.workspaceDir?.toLowerCase() === ctx.state.workspaceDir.toLowerCase());
        openEntries.push({ group: 'Open Workspaces', idOrDir: w.workspaceId || w.workspaceDir, name, dir, active, vcs: w.vcsKind, runs: Number(w.activeTurns || 0) + Number(w.activeSubagents || 0) });
      }
      const savedEntries = [];
      const combined = [...registryItems, ...recentDirs.map((d) => ({ workspaceDir: d, workspaceName: baseName(d) }))];
      for (const item of combined) {
        const dir = item.workspaceDir || '';
        if (!dir || seen.has(dir.toLowerCase())) continue;
        seen.add(dir.toLowerCase());
        const name = item.workspaceName || baseName(dir);
        if (q && !name.toLowerCase().includes(q) && !dir.toLowerCase().includes(q)) continue;
        savedEntries.push({ group: 'Recent & Saved Projects', idOrDir: dir, name, dir, active: false, vcs: item.vcsKind });
      }
      return [...openEntries, ...savedEntries];
    };

    const renderList = () => {
      const items = buildEntries(searchIn.value);
      if (selectedIdx >= items.length) selectedIdx = Math.max(0, items.length - 1);
      listWrap.replaceChildren();
      if (!items.length) {
        listWrap.appendChild(el('div', 'empty-state secondary', 'No matching workspaces. Click "+ Add or Create Project…" below.'));
        return items;
      }
      let lastGroup = '';
      items.forEach((item, idx) => {
        if (item.group !== lastGroup) {
          lastGroup = item.group;
          listWrap.appendChild(el('div', 'ws-switcher-group mono', item.group));
        }
        const row = el('button', `ws-switcher-item${idx === selectedIdx ? ' is-selected' : ''}${item.active ? ' is-active' : ''}`, null, { type: 'button' });
        const left = el('div', 'ws-switcher-main');
        left.append(el('span', 'ws-switcher-name', item.name), el('span', 'ws-switcher-path mono muted', item.dir));
        const right = el('div', 'ws-switcher-meta');
        if (item.runs > 0) right.appendChild(el('span', 'badge badge-gold mono', `●${item.runs}`));
        if (item.vcs) right.appendChild(el('span', 'badge mono', item.vcs));
        if (item.active) right.appendChild(el('span', 'badge badge-gemini mono', 'Active'));
        row.append(left, right);
        row.addEventListener('click', () => { void pickTarget(item.idOrDir); });
        listWrap.appendChild(row);
      });
      return items;
    };

    let rendered = renderList();
    searchIn.addEventListener('input', () => { selectedIdx = 0; rendered = renderList(); });
    searchIn.addEventListener('keydown', (ev) => {
      if (ev.key === 'ArrowDown' && rendered.length) { ev.preventDefault(); selectedIdx = (selectedIdx + 1) % rendered.length; rendered = renderList(); }
      else if (ev.key === 'ArrowUp' && rendered.length) { ev.preventDefault(); selectedIdx = (selectedIdx - 1 + rendered.length) % rendered.length; rendered = renderList(); }
      else if (ev.key === 'Enter' && rendered[selectedIdx]) { ev.preventDefault(); void pickTarget(rendered[selectedIdx].idOrDir); }
    });

    void ctx?.invokeIpc?.('workspace:listRegistry', { includeArchived: false }).then((res) => {
      if (disposed) return;
      const list = Array.isArray(res?.active) ? res.active : (Array.isArray(res?.workspaces) ? res.workspaces : null);
      if (list) { registryItems = list; rendered = renderList(); }
    }).catch(() => undefined);
  });
}
