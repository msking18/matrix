/** @fileoverview Dedicated 3-tab Add / Create / Clone Project modal. */
import { attachBrowseButton } from './folder-picker-modal.js';
import { field, mkIn, modalActions, mountModal, runSubmit } from './workspace-modals.js';

const el = (tag, cls, text, props) => Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text != null ? { textContent: String(text) } : {}, props || {});
const baseName = (dir) => String(dir || '').split(/[\\/]/).filter(Boolean).pop() || String(dir || '');

/** Opens the dedicated Add Project modal (Open Folder, Create New Project, Clone Repository). */
export function openAddProjectModal(ctx, initialTab = 'open') {
  mountModal('Add or Open Project', false, (body, close) => {
    let activeTab = initialTab;
    let disposed = false;
    let registryItems = [];
    const tabsBar = el('div', 'protocol-pills');
    tabsBar.style.marginBottom = '10px';
    const content = el('div', 'view-stack');
    body.append(tabsBar, content);

    const openTarget = async (dirOrId, msg) => {
      if (typeof ctx?.switchWorkspace === 'function') {
        await ctx.switchWorkspace(dirOrId, { view: 'dag', force: true });
      } else {
        await ctx?.invokeIpc?.('workspace:switchProject', { workspaceDir: dirOrId });
        await ctx?.refreshWorkspaceHealth?.();
        await ctx?.switchView?.('dag');
      }
      ctx?.showToast?.(msg);
      close();
    };

    const renderTab = () => {
      tabsBar.replaceChildren();
      for (const [id, label] of [['open', 'Open Folder'], ['create', 'Create New'], ['clone', 'Clone Repo']]) {
        const b = el('button', `protocol-pill${activeTab === id ? ' is-active' : ''}`, label, { type: 'button' });
        b.addEventListener('click', () => { activeTab = id; renderTab(); });
        tabsBar.appendChild(b);
      }

      content.replaceChildren();
      const form = el('form', 'view-stack');
      const { actions, submitBtn } = modalActions(
        activeTab === 'open' ? 'Open Project' : activeTab === 'create' ? 'Create Project' : 'Clone & Open',
        close,
      );

      if (activeTab === 'open') {
        const filterIn = mkIn('text', 'input', { placeholder: 'Filter Matrix projects…', autocomplete: 'off' });
        const listWrap = el('div', 'ws-switcher-list');
        listWrap.style.maxHeight = '190px';
        listWrap.style.overflowY = 'auto';

        const drawProjects = () => {
          const q = filterIn.value.trim().toLowerCase();
          const seen = new Set();
          const openDirs = new Set((ctx?.state?.openWorkspaces || []).map((w) => String(w.workspaceDir || '').toLowerCase()).filter(Boolean));
          const items = [];
          const pushItem = (dir, name) => {
            const key = String(dir || '').trim().toLowerCase();
            if (!key || seen.has(key)) return;
            seen.add(key);
            const label = name || baseName(dir);
            if (q && !`${label} ${dir}`.toLowerCase().includes(q)) return;
            items.push({ dir, name: label, isOpen: openDirs.has(key) });
          };
          for (const w of ctx?.state?.openWorkspaces || []) pushItem(w.workspaceDir, w.workspaceName);
          for (const w of registryItems) if (!w.archivedAt) pushItem(w.workspaceDir, w.workspaceName);
          for (const d of ctx?.state?.recentWorkspaces || []) pushItem(d);

          listWrap.replaceChildren();
          if (!items.length) {
            listWrap.appendChild(el('div', 'muted mono', q ? 'No matching Matrix projects.' : 'No saved Matrix projects yet.', { style: 'font-size:11px;padding:6px 4px;' }));
            return;
          }
          for (const item of items) {
            const row = el('button', 'ws-switcher-item', null, { type: 'button' });
            const left = el('div', 'ws-switcher-main');
            left.append(el('span', 'ws-switcher-title', item.name), el('span', 'ws-switcher-path mono', item.dir));
            row.append(left);
            if (item.isOpen) row.append(el('span', 'badge badge-openai mono', 'Open'));
            row.addEventListener('click', () => {
              disposed = true;
              void openTarget(item.dir, `Opened project ${item.name}`);
            });
            listWrap.appendChild(row);
          }
        };
        filterIn.addEventListener('input', drawProjects);
        drawProjects();

        const pathIn = mkIn('text', 'input mono', { value: ctx?.state?.workspaceDir || '', placeholder: 'D:\\Projects\\my-app or /workspace/app', required: true });
        form.append(
          field('Matrix Projects', filterIn),
          listWrap,
          field('Or Browse Local Folder', attachBrowseButton(ctx, pathIn, { title: 'Select Project Folder' })),
          actions,
        );
        form.addEventListener('submit', (ev) => {
          ev.preventDefault();
          const dir = pathIn.value.trim();
          if (dir) { disposed = true; void runSubmit(ctx, submitBtn, () => openTarget(dir, `Opened project ${dir}`)); }
        });
      } else if (activeTab === 'create') {
        const nameIn = mkIn('text', 'input', { placeholder: 'Optional display name (defaults to folder name)', required: false });
        const parentIn = mkIn('text', 'input mono', { placeholder: 'D:\\Projects\\my-new-app', required: true });
        const gitRow = el('label', 'toggle-row');
        const gitCb = mkIn('checkbox', null, { checked: true });
        gitRow.append(el('span', null, 'Initialize Git repository'), gitCb);
        form.append(
          field('Project Directory (Root)', attachBrowseButton(ctx, parentIn, { title: 'Select Project Root Folder' })),
          field('Project Name (Optional)', nameIn),
          gitRow,
          actions,
        );
        form.addEventListener('submit', (ev) => {
          ev.preventDefault();
          void runSubmit(ctx, submitBtn, async () => {
            const res = await ctx.invokeIpc('project:openOrCreate', {
              mode: 'NEW',
              name: nameIn.value.trim(),
              path: parentIn.value.trim(),
              usePathAsRoot: true,
              initGit: gitCb.checked,
            });
            await openTarget(res.workspaceDir || res.workspaceId, `Created ${res.workspaceName || nameIn.value.trim()}`);
          });
        });
      } else {
        const urlIn = mkIn('text', 'input mono', { placeholder: 'https://github.com/org/repo.git', required: true });
        const destIn = mkIn('text', 'input mono', { placeholder: 'D:\\Projects\\repo', required: true });
        form.append(
          field('Git Repository URL', urlIn),
          field('Destination Folder', attachBrowseButton(ctx, destIn, { title: 'Select Destination Folder' })),
          actions,
        );
        form.addEventListener('submit', (ev) => {
          ev.preventDefault();
          void runSubmit(ctx, submitBtn, async () => {
            const res = await ctx.invokeIpc('project:openOrCreate', {
              mode: 'REMOTE',
              remoteUrl: urlIn.value.trim(),
              path: destIn.value.trim(),
            });
            await openTarget(res.workspaceDir || res.workspaceId, `Cloned ${res.workspaceName || 'repository'}`);
          });
        });
      }
      content.appendChild(form);
      content.querySelector('input')?.focus();
    };

    renderTab();
    void ctx?.invokeIpc?.('workspace:listRegistry', { includeArchived: false }).then((res) => {
      if (disposed) return;
      const list = Array.isArray(res?.active) ? res.active : (Array.isArray(res?.workspaces) ? res.workspaces : null);
      if (list) {
        registryItems = list;
        if (activeTab === 'open') renderTab();
      }
    }).catch(() => undefined);
  });
}
