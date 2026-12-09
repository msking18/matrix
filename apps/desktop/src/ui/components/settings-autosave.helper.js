/** @fileoverview Helpers for merged Settings: nested path helpers, appearance sync, and Project Permissions section. */
import { h } from './dom.js';
import { mxEmptyState, mxTabs } from './mx-primitives.js';
import {
  renderFoldersSection,
  renderGovernanceSection,
  renderPermissionsSection,
  renderRulesSkillsSection,
} from './workspace-settings-sections.js';

const WS_TABS = [
  ['permissions', 'Permissions & Presets'],
  ['folders', 'Project Folders'],
  ['rules-skills', 'Rules, Skills & MCP'],
  ['governance', 'Confidence & Gates'],
];

export const deepClone = (obj) => JSON.parse(JSON.stringify(obj || {}));

export function setNested(obj, path, value) {
  let cur = obj;
  for (let i = 0; i < path.length - 1; i += 1) {
    const k = path[i];
    if (!cur[k] || typeof cur[k] !== 'object') cur[k] = {};
    cur = cur[k];
  }
  cur[path[path.length - 1]] = value;
}

export function getNested(obj, path) {
  let cur = obj;
  for (const k of path) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = cur[k];
  }
  return cur;
}

let systemThemeMql = null;
let systemThemeListener = null;

function resolveEffectiveTheme(choice) {
  if (choice === 'system') {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      return window.matchMedia('(prefers-color-scheme: light)').matches ? 'mochi' : 'graphite';
    }
    return 'graphite';
  }
  return ['graphite', 'ink', 'contrast', 'dusk', 'mochi'].includes(choice) ? choice : 'graphite';
}

/** Applies live appearance preferences (`fontSizePx`, `uiTheme`, `uiDensity`) to `document.documentElement`. */
export function applyAppearanceSettings(settings) {
  if (!settings || typeof document === 'undefined') return;
  const root = document.documentElement;
  if (settings.fontSizePx) root.style.fontSize = `${settings.fontSizePx}px`;
  const themeChoice = settings.uiTheme || 'graphite';
  root.dataset.theme = resolveEffectiveTheme(themeChoice);
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    if (!systemThemeMql) systemThemeMql = window.matchMedia('(prefers-color-scheme: light)');
    if (systemThemeListener) {
      systemThemeMql.removeEventListener?.('change', systemThemeListener);
      systemThemeListener = null;
    }
    if (themeChoice === 'system') {
      systemThemeListener = () => { root.dataset.theme = resolveEffectiveTheme('system'); };
      systemThemeMql.addEventListener?.('change', systemThemeListener);
    }
  }
  root.dataset.density = settings.uiDensity || 'cozy';
}

/** Renders the Project Permissions (`workspace-policy`) sub-tabs inside Settings. */
export async function renderWorkspacePolicyPane({ pane, ctx, state, effectiveSettings, onSave }) {
  if (!ctx?.state?.workspaceDir) {
    pane.replaceChildren(mxEmptyState({
      title: 'No project open',
      description: 'Open a project workspace to configure permissions, included folders, and active rules or skills.',
    }));
    return;
  }
  if (!state.wsDraft) {
    const [wsRes, catRes] = await Promise.all([
      ctx.invokeIpc('workspace:getSettings'),
      ctx.invokeIpc('customizations:getCatalog').catch(() => null),
    ]);
    state.wsDraft = deepClone(wsRes?.settings || {});
    state.wsSubdirs = wsRes?.availableSubdirs || [];
    state.wsCatalog = catRes;
  }
  const sectionHost = h('div', { className: 'mx-settings-pane' });
  const paintWsSection = () => {
    if (state.wsTab === 'permissions') renderPermissionsSection(sectionHost, state.wsDraft, onSave);
    else if (state.wsTab === 'folders') renderFoldersSection(sectionHost, state.wsDraft, state.wsSubdirs, ctx, onSave);
    else if (state.wsTab === 'rules-skills') renderRulesSkillsSection(sectionHost, state.wsDraft, state.wsCatalog, onSave);
    else renderGovernanceSection(sectionHost, state.wsDraft, effectiveSettings || {}, onSave);
  };
  const tabs = mxTabs({
    items: WS_TABS,
    value: state.wsTab,
    onChange: (next) => { state.wsTab = next; paintWsSection(); },
  });
  paintWsSection();
  pane.replaceChildren(h('div', { className: 'mx-ws-policy-tabs' }, tabs, sectionHost));
}
