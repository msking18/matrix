/** @fileoverview Dedicated Workspace Settings view (Permissions, Project Folders, Active Rules/Skills, Governance). */
import {
  renderFoldersSection,
  renderGovernanceSection,
  renderPermissionsSection,
  renderRulesSkillsSection,
} from '../components/workspace-settings-sections.js';

const SECTIONS = [
  ['permissions', 'Permissions & Presets'],
  ['folders', 'Project Folders'],
  ['rules-skills', 'Rules, Skills & MCP'],
  ['governance', 'Confidence & Gates'],
];

const el = (tag, cls, text, props, css) => {
  const n = Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text != null ? { textContent: String(text) } : {}, props || {});
  if (css) Object.assign(n.style, css);
  return n;
};
const clone = (o) => JSON.parse(JSON.stringify(o || {}));

/**
 * Mounts the dedicated Workspace Settings screen (`workspace-settings` perspective or embedded in Settings).
 */
export async function mountWorkspaceSettingsView(container, ctx, opts = {}) {
  const root = el('div', 'view-stack settings-view');
  if (!ctx?.state?.workspaceDir) {
    root.append(el('div', 'card empty-state', 'Open a project workspace first to configure workspace permissions, included folders, and active rules/skills.'));
    container.replaceChildren(root);
    return;
  }

  let activeTab = 'permissions';
  let snap = null;
  let draft = null;
  let catalog = null;
  let dirty = false;

  const header = el('div', 'view-header');
  const leftHead = el('div');
  const titleRow = el('div', 'topbar-left', null, null, { gap: '8px' });
  titleRow.append(el('h2', 'view-title', `Workspace Settings · ${ctx.state.workspaceName || 'Project'}`), el('span', 'badge badge-gold mono', 'WORKSPACE'));
  const pathSub = el('div', 'muted mono', `${ctx.state.workspaceDir}/.matrix/workspace-settings.json`, null, { fontSize: '11px' });
  leftHead.append(titleRow, pathSub);

  const rightHead = el('div', 'topbar-right', null, null, { gap: '8px' });
  const resetBtn = el('button', 'btn btn-sm', 'Reset Defaults', { type: 'button' });
  const saveBtn = el('button', 'btn btn-sm btn-primary', 'Save Workspace Settings', { type: 'button', disabled: true });
  rightHead.append(resetBtn, saveBtn);
  header.append(leftHead, rightHead);

  const shell = el('div', 'settings-layout');
  const nav = el('nav', 'settings-nav card', null, { 'aria-label': 'Workspace Settings sections' });
  const pane = el('div', 'settings-pane view-stack');
  if (!opts.embedded) shell.append(nav, pane);
  else shell.append(nav, pane);
  root.append(header, shell);
  container.replaceChildren(root);

  const navBtns = new Map();
  const syncBtns = () => {
    saveBtn.disabled = !dirty;
    for (const [id, b] of navBtns) b.classList.toggle('is-active', id === activeTab);
  };
  const markDirty = () => { dirty = true; syncBtns(); };

  const renderSection = () => {
    syncBtns();
    if (!draft) return;
    if (activeTab === 'permissions') renderPermissionsSection(pane, draft, markDirty);
    else if (activeTab === 'folders') renderFoldersSection(pane, draft, snap?.availableSubdirs || [], ctx, markDirty);
    else if (activeTab === 'rules-skills') renderRulesSkillsSection(pane, draft, catalog, markDirty);
    else renderGovernanceSection(pane, draft, ctx?.state?.settings || {}, markDirty);
  };

  const load = async () => {
    const [wsRes, catRes] = await Promise.all([
      ctx.invokeIpc('workspace:getSettings'),
      ctx.invokeIpc('customizations:getCatalog').catch(() => null),
    ]);
    snap = wsRes;
    catalog = catRes;
    draft = clone(wsRes.settings);
    dirty = false;
    if (wsRes.settingsPath) pathSub.textContent = wsRes.settingsPath;
    renderSection();
  };

  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true;
    try {
      snap = await ctx.invokeIpc('workspace:updateSettings', draft);
      draft = clone(snap.settings);
      dirty = false;
      if (ctx?.state) ctx.state.customizations = null;
      await ctx?.loadWorkspaceContext?.();
      ctx?.showToast?.('Workspace settings saved');
      renderSection();
    } catch (err) {
      ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
      syncBtns();
    }
  });

  resetBtn.addEventListener('click', async () => {
    resetBtn.disabled = true;
    try {
      snap = await ctx.invokeIpc('workspace:resetSettings');
      draft = clone(snap.settings);
      dirty = false;
      if (ctx?.state) ctx.state.customizations = null;
      await ctx?.loadWorkspaceContext?.();
      ctx?.showToast?.('Workspace settings reset to defaults');
      renderSection();
    } catch (err) {
      ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
    } finally { resetBtn.disabled = false; }
  });

  for (const [id, label] of SECTIONS) {
    const b = el('button', `settings-nav-btn${id === activeTab ? ' is-active' : ''}`, label, { type: 'button' });
    b.addEventListener('click', () => { activeTab = id; renderSection(); });
    navBtns.set(id, b); nav.append(b);
  }

  await load();
}
