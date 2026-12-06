/** @fileoverview Full-View Comprehensive Matrix Settings with Global Defaults & Project Overrides. */
import { renderFinOpsTab, renderHarnessTab, renderModelsTab } from '../components/settings-tabs-core.js';
import { renderAppearanceTab, renderDataArchiveTab, renderShortcutsTab } from '../components/settings-tabs-extra.js';
import { renderApiTab } from '../components/settings-tab-api.js';
import { mountWorkspaceSettingsView } from './workspace-settings.view.js';

const SECTIONS = [
  ['models', 'Providers & Models'],
  ['harness', 'Agent Harness & Safety'],
  ['finops', 'Hardware & FinOps'],
  ['appearance', 'Workspace & Appearance'],
  ['workspace-policy', 'Workspace Permissions & Scope'],
  ['api', 'API, Tokens & Webhooks'],
  ['shortcuts', 'Keyboard Shortcuts'],
  ['archive', 'Data & Archive'],
];

const el = (tag, cls, text, props, css) => {
  const n = Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text != null ? { textContent: String(text) } : {}, props || {});
  if (css) Object.assign(n.style, css);
  return n;
};
const deepClone = (obj) => JSON.parse(JSON.stringify(obj || {}));

function setNested(obj, path, value) {
  let cur = obj;
  for (let i = 0; i < path.length - 1; i += 1) {
    const k = path[i];
    if (!cur[k] || typeof cur[k] !== 'object') cur[k] = {};
    cur = cur[k];
  }
  cur[path[path.length - 1]] = value;
}

/** Applies live appearance preferences (`fontSizePx`, `uiDensity`, `glassIntensity`) to `document.documentElement`. */
export function applyAppearanceSettings(settings) {
  if (!settings || typeof document === 'undefined') return;
  const root = document.documentElement;
  if (settings.fontSizePx) root.style.fontSize = `${settings.fontSizePx}px`;
  root.dataset.density = settings.uiDensity || 'cozy';
  root.dataset.glass = settings.glassIntensity || 'high';
}

/** Mounts the Full-View Settings screen (`Ctrl+,`) into `container`. */
export async function mountSettingsView(container, ctx) {
  let activeTab = ctx?.state?.settingsTab || 'models';
  let scope = 'global';
  let snap = { global: {}, projectOverrides: {}, effective: {} };
  let draft = {};
  let dirtyPatch = {};
  let vaultKeys = [];
  let availableModels = [];

  const root = el('div', 'view-stack settings-view');
  const header = el('div', 'view-header');
  const leftHead = el('div');
  const titleRow = el('div', 'topbar-left', null, null, { gap: '8px' });
  titleRow.append(el('h2', 'view-title', 'Matrix Settings & Preferences'), el('span', 'badge badge-gold mono', 'CTRL+,'));
  leftHead.append(titleRow, el('div', 'muted', 'Global user preferences persisted in SQLite with optional per-project overrides.', null, { fontSize: '11.5px' }));

  const rightHead = el('div', 'topbar-right', null, null, { flexWrap: 'wrap' });
  const scopeBar = el('div', 'subtab-bar');
  const hasWs = Boolean(ctx?.state?.workspaceDir);
  const globBtn = el('button', 'subtab-btn is-active', 'Global Defaults', { type: 'button' });
  const projBtn = el('button', 'subtab-btn', hasWs ? `Project Override (${ctx?.state?.workspaceName || 'workspace'})` : 'Project Override (No Project)', { type: 'button', disabled: !hasWs, title: hasWs ? '' : 'Open a project workspace to configure per-project overrides' });
  scopeBar.append(globBtn, projBtn);

  const resetOvBtn = el('button', 'btn btn-sm', 'Reset Project Overrides', { type: 'button' }, { display: 'none' });
  const saveBtn = el('button', 'btn btn-sm btn-primary', 'Save Changes', { type: 'button', disabled: true });
  rightHead.append(scopeBar, resetOvBtn, saveBtn);
  header.append(leftHead, rightHead);

  const shell = el('div', 'settings-layout');
  const nav = el('nav', 'settings-nav card', null, { 'aria-label': 'Settings sections' });
  const pane = el('div', 'settings-pane view-stack');
  shell.append(nav, pane);
  root.append(header, shell);
  container.replaceChildren(root);

  const navBtns = new Map();
  const syncButtons = () => {
    const isWsPolicy = activeTab === 'workspace-policy';
    globBtn.classList.toggle('is-active', scope === 'global');
    projBtn.classList.toggle('is-active', scope === 'project');
    rightHead.style.display = isWsPolicy ? 'none' : '';
    resetOvBtn.style.display = scope === 'project' ? '' : 'none';
    saveBtn.disabled = Object.keys(dirtyPatch).length === 0;
    for (const [id, b] of navBtns) b.classList.toggle('is-active', id === activeTab);
  };

  const setField = (path, val) => {
    setNested(draft, path, val);
    setNested(dirtyPatch, path, val);
    syncButtons();
  };

  const renderTab = async () => {
    syncButtons();
    if (ctx?.state) ctx.state.settingsTab = activeTab;
    if (activeTab === 'models') renderModelsTab(pane, draft, setField, ctx, vaultKeys, availableModels);
    else if (activeTab === 'harness') renderHarnessTab(pane, draft, setField);
    else if (activeTab === 'finops') renderFinOpsTab(pane, draft, setField);
    else if (activeTab === 'appearance') renderAppearanceTab(pane, draft, setField, ctx);
    else if (activeTab === 'workspace-policy') await mountWorkspaceSettingsView(pane, ctx, { embedded: true });
    else if (activeTab === 'api') await renderApiTab(pane, draft, setField, ctx);
    else if (activeTab === 'shortcuts') renderShortcutsTab(pane, draft, setField);
    else await renderDataArchiveTab(pane, draft, ctx, handleImport, () => renderTab());
  };

  const syncDraftFromSnap = () => {
    draft = deepClone(scope === 'global' ? snap.global : snap.effective);
    dirtyPatch = {};
  };

  const loadAll = async () => {
    const [effRes, keysRes, modelsRes] = await Promise.allSettled([
      ctx.invokeIpc('settings:getEffective'),
      ctx.invokeIpc('vault:listMaskedKeys'),
      ctx.invokeIpc('vault:listAvailableModels'),
    ]);
    if (effRes.status === 'fulfilled' && effRes.value) {
      snap = effRes.value;
      if (ctx?.state) { ctx.state.settings = snap.effective; ctx.state.orchestration = snap.effective?.orchestration || null; }
      applyAppearanceSettings(snap.effective);
    }
    vaultKeys = keysRes.status === 'fulfilled' && Array.isArray(keysRes.value) ? keysRes.value : [];
    availableModels = modelsRes.status === 'fulfilled' && Array.isArray(modelsRes.value?.models) ? modelsRes.value.models : [];
    syncDraftFromSnap();
    await renderTab();
  };

  const saveChanges = async (patchOverride) => {
    const payload = patchOverride ?? (scope === 'global' ? draft : dirtyPatch);
    saveBtn.disabled = true;
    try {
      const ch = scope === 'global' ? 'settings:updateGlobal' : 'settings:updateProjectOverrides';
      snap = await ctx.invokeIpc(ch, payload);
      if (ctx?.state) { ctx.state.settings = snap.effective; ctx.state.orchestration = snap.effective?.orchestration || null; }
      applyAppearanceSettings(snap.effective);
      ctx?.syncTelemetryInterval?.();
      syncDraftFromSnap();
      ctx?.showToast?.(scope === 'global' ? 'Global settings saved' : 'Project overrides saved');
      await renderTab();
    } catch (err) {
      ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
      syncButtons();
    }
  };

  const handleImport = async (parsed) => {
    if (!parsed || typeof parsed !== 'object') throw new Error('Invalid settings JSON object.');
    await saveChanges(parsed);
  };

  for (const [id, label] of SECTIONS) {
    const b = el('button', `settings-nav-btn${id === activeTab ? ' is-active' : ''}`, label, { type: 'button' });
    b.addEventListener('click', () => { activeTab = id; void renderTab(); });
    navBtns.set(id, b); nav.append(b);
  }
  globBtn.addEventListener('click', () => { scope = 'global'; syncDraftFromSnap(); void renderTab(); });
  projBtn.addEventListener('click', () => { if (!ctx?.state?.workspaceDir) return; scope = 'project'; syncDraftFromSnap(); void renderTab(); });
  saveBtn.addEventListener('click', () => { void saveChanges(); });
  resetOvBtn.addEventListener('click', async () => {
    resetOvBtn.disabled = true;
    try {
      snap = await ctx.invokeIpc('settings:resetProjectOverrides');
      if (ctx?.state) { ctx.state.settings = snap.effective; ctx.state.orchestration = snap.effective?.orchestration || null; }
      applyAppearanceSettings(snap.effective);
      syncDraftFromSnap();
      ctx?.showToast?.('Project overrides reset to Global defaults');
      await renderTab();
    } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
    finally { resetOvBtn.disabled = false; }
  });

  await loadAll();
}
