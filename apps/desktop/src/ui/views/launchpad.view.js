/** @fileoverview Perspective 0: Home (Recent Projects, Add Project drawer, and Quick Chats). */
import { h } from '../components/core/dom.js';
import { mxButton, mxSegmented, mxStatus, mxSwitch } from '../components/core/mx-primitives.js';
import { openMxDrawer } from '../components/core/mx-overlays.js';
import { attachBrowseButton } from '../components/modals/folder-picker-modal.js';
import { buildWorkspaceBuckets, createQuickChatCard, createWorkspacesCard } from '../components/shell/launchpad-lists.js';

const baseName = (dir) => String(dir || '').split(/[\\/]/).filter(Boolean).pop() || String(dir || '');

async function openProjectAndNavigate(ctx, btn, payload, msg) {
  if (btn) btn.disabled = true;
  try {
    const res = await ctx.invokeIpc('project:openOrCreate', payload);
    if (ctx.switchWorkspace && (res?.workspaceDir || res?.workspaceId)) await ctx.switchWorkspace(res.workspaceDir || res.workspaceId, { view: 'dag', force: true });
    else { ctx.applyWorkspaceContext?.(res); await ctx.refreshWorkspaceHealth?.(); await ctx.switchView?.('dag'); }
    ctx.showToast?.(msg || `Opened ${res?.workspaceName || res?.workspaceDir || 'workspace'}`);
  } catch (err) {
    ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error');
    if (btn) btn.disabled = false;
  }
}

function openAddProjectDrawer(ctx) {
  openMxDrawer({
    title: 'Add project',
    subtitle: 'Create a new workspace, open an existing folder, or clone a remote repository.',
    renderBody: (body, close) => {
      let mode = 'new';
      const formHost = h('div');
      const defaultParent = ctx?.state?.settings?.defaultProjectsDir || ctx?.state?.workspaceDir || '';

      const paintForm = () => {
        if (mode === 'new') {
          const nameIn = h('input', { className: 'mx-input mx-mono', type: 'text', placeholder: 'Optional display name (defaults to folder name)', required: false });
          const parentIn = h('input', { className: 'mx-input mx-mono', type: 'text', value: defaultParent, placeholder: 'D:\\Projects\\my-agent-app', required: true });
          let initGit = true;
          const submitBtn = h('button', { className: 'mx-btn mx-btn--primary', type: 'submit', textContent: 'Create & Launch Graph' });
          formHost.replaceChildren(h('form', {
            className: 'mx-drawer-form',
            onSubmit: async (ev) => {
              ev.preventDefault();
              const name = nameIn.value.trim(), path = parentIn.value.trim();
              if (!path) return;
              await openProjectAndNavigate(ctx, submitBtn, { mode: 'NEW', path, usePathAsRoot: true, ...(name ? { name } : {}), initGit }, `Created project "${name || baseName(path)}"`);
              close();
            },
          },
            h('div', { className: 'mx-field' }, h('label', { className: 'mx-field-label' }, 'Project Directory (Root)'), attachBrowseButton(ctx, parentIn, { title: 'Select Project Root Folder' })),
            h('div', { className: 'mx-field' }, h('label', { className: 'mx-field-label' }, 'Project Name (Optional)'), nameIn),
            mxSwitch({ label: 'Initialize Git Repository', checked: true, onChange: (v) => { initGit = v; } }),
            h('div', { className: 'mx-inline-actions' }, submitBtn, mxButton({ label: 'Cancel', variant: 'ghost', onClick: close })),
          ));
        } else if (mode === 'open') {
          const localIn = h('input', { className: 'mx-input mx-mono', type: 'text', value: ctx?.state?.workspaceDir || '', placeholder: 'D:\\Projects\\existing-app', required: true });
          const submitBtn = h('button', { className: 'mx-btn mx-btn--primary', type: 'submit', textContent: 'Open Local Workspace' });
          formHost.replaceChildren(h('form', {
            className: 'mx-drawer-form',
            onSubmit: async (ev) => {
              ev.preventDefault();
              const path = localIn.value.trim();
              if (!path) return;
              await openProjectAndNavigate(ctx, submitBtn, { mode: 'LOCAL', path }, `Opened workspace ${baseName(path)}`);
              close();
            },
          },
            h('div', { className: 'mx-field' }, h('label', { className: 'mx-field-label' }, 'Local Folder Path'), attachBrowseButton(ctx, localIn, { title: 'Select Local Workspace' })),
            h('div', { className: 'mx-inline-actions' }, submitBtn, mxButton({ label: 'Cancel', variant: 'ghost', onClick: close })),
          ));
        } else {
          const urlIn = h('input', { className: 'mx-input mx-mono', type: 'text', placeholder: 'https://github.com/org/repo.git', required: true });
          const destIn = h('input', { className: 'mx-input mx-mono', type: 'text', placeholder: 'D:\\Projects\\cloned-repo', required: true });
          const submitBtn = h('button', { className: 'mx-btn mx-btn--primary', type: 'submit', textContent: 'Clone & Initialize' });
          formHost.replaceChildren(h('form', {
            className: 'mx-drawer-form',
            onSubmit: async (ev) => {
              ev.preventDefault();
              const remoteUrl = urlIn.value.trim(), path = destIn.value.trim();
              if (!remoteUrl || !path) return;
              await openProjectAndNavigate(ctx, submitBtn, { mode: 'REMOTE', remoteUrl, path }, `Cloned ${baseName(path)}`);
              close();
            },
          },
            h('div', { className: 'mx-field' }, h('label', { className: 'mx-field-label' }, 'Remote Git URL'), urlIn),
            h('div', { className: 'mx-field' }, h('label', { className: 'mx-field-label' }, 'Destination Path'), attachBrowseButton(ctx, destIn, { title: 'Select Clone Destination' })),
            h('div', { className: 'mx-inline-actions' }, submitBtn, mxButton({ label: 'Cancel', variant: 'ghost', onClick: close })),
          ));
        }
      };

      paintForm();
      body.append(h('div', { className: 'mx-drawer-form' },
        mxSegmented({
          ariaLabel: 'Add project mode',
          value: mode,
          items: [['new', 'New'], ['open', 'Open'], ['clone', 'Clone']],
          onChange: (next) => { mode = next; paintForm(); },
        }),
        formHost,
      ));
    },
  });
}

function renderActiveBanner(ctx) {
  const st = ctx?.state || {}, dir = st.workspaceDir || '';
  if (!dir) return null;
  const name = st.workspaceName || baseName(dir);
  const fileCount = Array.isArray(st.workspaceFiles) ? st.workspaceFiles.length : 0;
  return h('section', { className: 'mx-home-hero' },
    h('div', { className: 'mx-field' },
      h('div', { className: 'mx-tool-meta' },
        h('strong', null, name),
        mxStatus('active', { text: 'ACTIVE' }),
        h('span', { className: 'mx-tag' }, st.vcsKind || 'git'),
        h('span', { className: 'mx-tag' }, `${fileCount} files`),
      ),
      h('div', { className: 'mx-inline-actions' },
        h('span', { className: 'mx-meta-line' }, dir),
        mxButton({
          label: 'Copy path',
          size: 'sm',
          
          onClick: async () => {
            try { await navigator.clipboard?.writeText(dir); ctx.showToast?.('Workspace path copied'); }
            catch { ctx.showToast?.('Clipboard unavailable', 'error'); }
          },
        }),
      ),
    ),
    mxButton({ label: 'Resume Graph', variant: 'primary', onClick: () => { void ctx?.switchView?.('dag'); } }),
  );
}

/** Mounts the Home view into `container`. */
export async function mountLaunchpadView(container, ctx) {
  const [regRes, impRes] = await Promise.allSettled([
    ctx?.invokeIpc?.('workspace:listRegistry', { includeArchived: true }),
    ctx?.invokeIpc?.('quickChat:list', { includeArchived: true }),
  ]);
  const regData = regRes.status === 'fulfilled' && regRes.value ? regRes.value : { active: [], archived: [] };
  const impData = impRes.status === 'fulfilled' && impRes.value ? impRes.value : { active: [], archived: [] };

  const buckets = buildWorkspaceBuckets(ctx, regData);
  const impArchived = Array.isArray(impData?.archived) ? impData.archived : [];
  const archivedTotal = impArchived.length + buckets.archived.length;
  let viewMode = ctx?.state?.launchpadViewMode === 'archived' ? 'archived' : 'active';

  const filterIn = h('input', { className: 'mx-input mx-mono', type: 'search', placeholder: 'Filter projects & quick chats...' });
  const refresh = () => mountLaunchpadView(container, ctx);

  const workspaces = createWorkspacesCard(ctx, buckets, refresh, openProjectAndNavigate);
  const quickChat = createQuickChatCard(ctx, impData, refresh);
  const repaint = () => {
    const q = filterIn.value || '';
    workspaces.render(viewMode, q);
    quickChat.render(viewMode, q);
  };
  filterIn.addEventListener('input', repaint);
  repaint();

  const header = h('header', { className: 'mx-view-header' },
    h('div', { className: 'mx-view-head-left' },
      h('h1', { className: 'mx-title' }, 'Home'),
      h('div', { className: 'mx-small' }, 'Recent projects and quick isolated chats.'),
    ),
    h('div', { className: 'mx-view-head-right' },
      filterIn,
      mxSegmented({
        ariaLabel: 'Home filter',
        value: viewMode,
        items: [['active', 'Active'], ['archived', `Archived (${archivedTotal})`]],
        onChange: (next) => { viewMode = next; if (ctx?.state) ctx.state.launchpadViewMode = next; repaint(); },
      }),
      mxButton({ label: 'Add project', iconName: 'add', variant: 'primary', size: 'sm', onClick: () => openAddProjectDrawer(ctx) }),
      mxButton({
        label: 'Sync',
        iconName: 'refresh',
        size: 'sm',
        onClick: async (ev) => {
          ev.currentTarget.disabled = true;
          await Promise.allSettled([ctx?.refreshWorkspaceHealth?.(), ctx?.refreshTopTelemetry?.()]);
          await refresh();
        },
      }),
    ),
  );

  container.replaceChildren(h('div', { className: 'mx-home-view' }, header, renderActiveBanner(ctx), workspaces.card, quickChat.card));
}
