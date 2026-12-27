/** @fileoverview Merged Matrix Settings screen (Global Defaults + This Project overrides) with per-control autosave. */
import { h } from '../components/core/dom.js';
import { mxButton, mxSegmented } from '../components/core/mx-primitives.js';
import { openMxConfirmDialog } from '../components/core/mx-overlays.js';
import {
  applyAppearanceSettings,
  deepClone,
  getNested,
  renderWorkspacePolicyPane,
  setNested,
} from '../components/settings/settings-autosave.helper.js';
import { renderFinOpsTab, renderHarnessTab, renderModelsTab } from '../components/settings/settings-tabs-core.js';
import { renderAppearanceTab, renderDataArchiveTab, renderShortcutsTab } from '../components/settings/settings-tabs-extra.js';
import { renderApiTab } from '../components/settings/settings-tab-api.js';
import { renderUpdatesTab } from '../components/settings/settings-tab-updates.js';

export { applyAppearanceSettings };

const SECTIONS = [
  ['models', 'Models & Providers'],
  ['harness', 'Agent & Safety'],
  ['finops', 'Hardware & Budget'],
  ['appearance', 'Appearance'],
  ['workspace-policy', 'Project Permissions'],
  ['api', 'API & Webhooks'],
  ['shortcuts', 'Shortcuts'],
  ['archive', 'Data & Archive'],
  ['updates', 'Updates & Diagnostics'],
];

/** Mounts the merged Settings screen (`Ctrl+,`) into `container`. */
export async function mountSettingsView(container, ctx, opts = {}) {
  const hasWs = Boolean(ctx?.state?.workspaceDir);
  let activeTab = opts.initialTab || ctx?.state?.settingsTab || 'models';
  let scope = (opts.initialScope || ctx?.state?.settingsScope || 'global') === 'project' && hasWs ? 'project' : 'global';
  let snap = { global: {}, projectOverrides: {}, effective: {} };
  let draft = {};
  let pendingPatch = {};
  let vaultKeys = [];
  let availableModels = [];
  let saveTimer = null;
  const wsState = { wsTab: 'permissions', wsDraft: null, wsSubdirs: [], wsCatalog: null };

  const root = h('div', { className: 'mx-settings-view' });
  const saveNote = h('span', { className: 'mx-autosave-note', dataset: { state: 'idle' } }, 'Saved');
  const setSaveNote = (text, state) => {
    saveNote.textContent = text;
    if (!saveNote.dataset) saveNote.dataset = {};
    saveNote.dataset.state = state;
  };

  const resetOvBtn = mxButton({
    label: 'Reset project overrides',
    size: 'sm',
    onClick: () => {
      openMxConfirmDialog({
        title: 'Reset project overrides',
        message: 'Clear all per-project setting overrides and revert to Global defaults?',
        confirmLabel: 'Reset overrides',
        destructive: true,
        onConfirm: async () => {
          snap = await ctx.invokeIpc('settings:resetProjectOverrides');
          if (ctx?.state) { ctx.state.settings = snap.effective; ctx.state.orchestration = snap.effective?.orchestration || null; }
          applyAppearanceSettings(snap.effective);
          syncDraftFromSnap();
          setSaveNote('Saved', 'saved');
          ctx?.showToast?.('Project overrides reset to Global defaults');
          await renderTab();
        },
      });
    },
  });

  const resetWsBtn = mxButton({
    label: 'Reset project permissions',
    size: 'sm',
    onClick: () => {
      openMxConfirmDialog({
        title: 'Reset project permissions',
        message: 'Revert workspace permissions, folders, and rule overrides to defaults?',
        confirmLabel: 'Reset permissions',
        destructive: true,
        onConfirm: async () => {
          const wsRes = await ctx.invokeIpc('workspace:resetSettings');
          wsState.wsDraft = deepClone(wsRes?.settings || {});
          if (ctx?.state) ctx.state.customizations = null;
          await ctx?.loadWorkspaceContext?.();
          setSaveNote('Saved', 'saved');
          ctx?.showToast?.('Workspace permissions reset to defaults');
          await renderTab();
        },
      });
    },
  });

  const scopeCtrl = mxSegmented({
    ariaLabel: 'Settings scope',
    value: scope,
    items: [
      ['global', 'Global defaults'],
      ['project', hasWs ? `This project (${ctx?.state?.workspaceName || 'workspace'})` : 'This project (no project)'],
    ],
    onChange: (next) => {
      if (next === 'project' && !ctx?.state?.workspaceDir) {
        scopeCtrl.querySelectorAll('button').forEach((b, idx) => b.setAttribute('aria-pressed', String(idx === 0)));
        return;
      }
      scope = next;
      if (ctx?.state) ctx.state.settingsScope = scope;
      syncDraftFromSnap();
      void renderTab();
    },
  });
  if (!hasWs) {
    const projBtn = scopeCtrl.querySelectorAll('button')[1];
    if (projBtn) { projBtn.disabled = true; projBtn.title = 'Open a project workspace to configure per-project overrides'; }
  }

  const header = h('div', { className: 'mx-settings-header' },
    h('div', { className: 'mx-settings-head-left' },
      h('h1', { className: 'mx-title' }, 'Settings'),
      h('div', { className: 'mx-small' }, 'Global user defaults and per-project overrides save automatically as you edit.'),
    ),
    h('div', { className: 'mx-settings-head-right' }, saveNote, scopeCtrl, resetOvBtn, resetWsBtn),
  );

  const nav = h('nav', { className: 'mx-settings-nav', 'aria-label': 'Settings sections' });
  const pane = h('div', { className: 'mx-settings-pane' });
  root.append(header, h('div', { className: 'mx-settings-shell' }, nav, pane));
  container.replaceChildren(root);

  const navBtns = new Map();
  const syncControls = () => {
    const isWsPolicy = activeTab === 'workspace-policy';
    const isGlobalOnly = isWsPolicy || activeTab === 'updates';
    scopeCtrl.hidden = isGlobalOnly;
    resetOvBtn.hidden = isGlobalOnly || scope !== 'project';
    resetWsBtn.hidden = !isWsPolicy || !hasWs;
    for (const [id, b] of navBtns) {
      if (id === activeTab) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    }
  };

  const syncDraftFromSnap = () => {
    draft = deepClone(scope === 'global' ? snap.global : snap.effective);
    pendingPatch = {};
  };

  const flushSave = async () => {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    const payload = scope === 'global' ? draft : pendingPatch;
    if (scope === 'project' && Object.keys(payload).length === 0) return;
    setSaveNote('Saving...', 'saving');
    try {
      const ch = scope === 'global' ? 'settings:updateGlobal' : 'settings:updateProjectOverrides';
      snap = await ctx.invokeIpc(ch, payload);
      if (ctx?.state) { ctx.state.settings = snap.effective; ctx.state.orchestration = snap.effective?.orchestration || null; }
      applyAppearanceSettings(snap.effective);
      ctx?.syncTelemetryInterval?.();
      syncDraftFromSnap();
      setSaveNote('Saved', 'saved');
    } catch (err) {
      setSaveNote('Save failed', 'error');
      ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const setField = (path, val, { debounce = false } = {}) => {
    setNested(draft, path, val);
    setNested(pendingPatch, path, val);
    setSaveNote('Saving...', 'saving');
    if (saveTimer) clearTimeout(saveTimer);
    if (debounce) saveTimer = setTimeout(() => { void flushSave(); }, 350);
    else void flushSave();
  };

  const fieldCtx = {
    getScope: () => scope,
    getSandboxStatus: () => snap.sandboxStatus || null,
    isOverridden: (path) => scope === 'project' && getNested(snap.projectOverrides, path) !== undefined,
    resetField: async (path) => {
      if (scope !== 'project') return;
      const patch = {};
      setNested(patch, path, null);
      setSaveNote('Saving...', 'saving');
      try {
        snap = await ctx.invokeIpc('settings:updateProjectOverrides', patch);
        if (ctx?.state) { ctx.state.settings = snap.effective; ctx.state.orchestration = snap.effective?.orchestration || null; }
        applyAppearanceSettings(snap.effective);
        syncDraftFromSnap();
        setSaveNote('Saved', 'saved');
        await renderTab();
      } catch (err) {
        setSaveNote('Save failed', 'error');
        ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
      }
    },
  };

  const flushWorkspaceSave = async () => {
    if (!wsState.wsDraft) return;
    setSaveNote('Saving...', 'saving');
    try {
      const wsRes = await ctx.invokeIpc('workspace:updateSettings', wsState.wsDraft);
      wsState.wsDraft = deepClone(wsRes?.settings || wsState.wsDraft);
      if (ctx?.state) ctx.state.customizations = null;
      await ctx?.loadWorkspaceContext?.();
      setSaveNote('Saved', 'saved');
    } catch (err) {
      setSaveNote('Save failed', 'error');
      ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleImport = async (parsed) => {
    if (!parsed || typeof parsed !== 'object') throw new Error('Invalid settings JSON object.');
    const ch = scope === 'global' ? 'settings:updateGlobal' : 'settings:updateProjectOverrides';
    snap = await ctx.invokeIpc(ch, parsed);
    if (ctx?.state) { ctx.state.settings = snap.effective; ctx.state.orchestration = snap.effective?.orchestration || null; }
    applyAppearanceSettings(snap.effective);
    syncDraftFromSnap();
    setSaveNote('Saved', 'saved');
    ctx?.showToast?.('Settings imported');
    await renderTab();
  };

  const renderTab = async () => {
    syncControls();
    if (ctx?.state) { ctx.state.settingsTab = activeTab; ctx.state.settingsScope = scope; }
    if (activeTab === 'models') renderModelsTab(pane, draft, setField, ctx, vaultKeys, availableModels, fieldCtx);
    else if (activeTab === 'harness') renderHarnessTab(pane, draft, setField, fieldCtx, ctx);
    else if (activeTab === 'finops') renderFinOpsTab(pane, draft, setField, fieldCtx);
    else if (activeTab === 'appearance') renderAppearanceTab(pane, draft, setField, ctx, fieldCtx);
    else if (activeTab === 'workspace-policy') await renderWorkspacePolicyPane({ pane, ctx, state: wsState, effectiveSettings: snap.effective, onSave: () => { void flushWorkspaceSave(); } });
    else if (activeTab === 'api') await renderApiTab(pane, draft, setField, ctx);
    else if (activeTab === 'shortcuts') renderShortcutsTab(pane, draft, setField, fieldCtx);
    else if (activeTab === 'updates') await renderUpdatesTab(pane, draft, setField, ctx);
    else await renderDataArchiveTab(pane, draft, ctx, handleImport, () => renderTab());
  };

  for (const [id, label] of SECTIONS) {
    const b = h('button', { className: 'mx-settings-nav-btn', type: 'button', textContent: label, onClick: () => { activeTab = id; void renderTab(); } });
    navBtns.set(id, b);
    nav.append(b);
  }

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
}
