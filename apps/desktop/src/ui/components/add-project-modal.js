/** @fileoverview Dedicated 3-tab Add / Create / Clone Project modal. */
import { attachBrowseButton } from './folder-picker-modal.js';
import { field, mkIn, modalActions, mountModal, runSubmit } from './workspace-modals.js';

const el = (tag, cls, text, props) => Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text != null ? { textContent: String(text) } : {}, props || {});

/** Opens the dedicated Add Project modal (Open Folder, Create New Project, Clone Repository). */
export function openAddProjectModal(ctx, initialTab = 'open') {
  mountModal('Add or Open Project', false, (body, close) => {
    let activeTab = initialTab;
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
        const pathIn = mkIn('text', 'input mono', { value: ctx?.state?.workspaceDir || '', placeholder: 'D:\\Projects\\my-app or /workspace/app', required: true });
        form.append(field('Local Workspace Folder', attachBrowseButton(ctx, pathIn, { title: 'Select Project Folder' })), actions);
        form.addEventListener('submit', (ev) => {
          ev.preventDefault();
          const dir = pathIn.value.trim();
          if (dir) void runSubmit(ctx, submitBtn, () => openTarget(dir, `Opened project ${dir}`));
        });
      } else if (activeTab === 'create') {
        const nameIn = mkIn('text', 'input', { placeholder: 'my-new-app', required: true });
        const parentIn = mkIn('text', 'input mono', { placeholder: 'D:\\Projects', required: true });
        const gitRow = el('label', 'toggle-row');
        const gitCb = mkIn('checkbox', null, { checked: true });
        gitRow.append(el('span', null, 'Initialize Git repository'), gitCb);
        form.append(
          field('Project Name', nameIn),
          field('Parent Directory', attachBrowseButton(ctx, parentIn, { title: 'Select Parent Folder' })),
          gitRow,
          actions,
        );
        form.addEventListener('submit', (ev) => {
          ev.preventDefault();
          void runSubmit(ctx, submitBtn, async () => {
            const res = await ctx.invokeIpc('project:openOrCreate', {
              mode: 'create',
              name: nameIn.value.trim(),
              parentDir: parentIn.value.trim(),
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
              mode: 'clone',
              gitUrl: urlIn.value.trim(),
              workspaceDir: destIn.value.trim(),
            });
            await openTarget(res.workspaceDir || res.workspaceId, `Cloned ${res.workspaceName || 'repository'}`);
          });
        });
      }
      content.appendChild(form);
      content.querySelector('input')?.focus();
    };

    renderTab();
  });
}
