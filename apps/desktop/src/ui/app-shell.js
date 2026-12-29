/** @fileoverview Matrix v3 UI application shell, authenticated IPC/SSE bridge, live telemetry, and perspective router. */
import { mountLaunchpadView } from './views/launchpad.view.js';
import { mountDagCanvasView } from './views/dag-canvas.view.js';
import { mountProvenanceBlameView } from './views/provenance-blame.view.js';
import { mountFinOpsHardwareView } from './views/finops-hardware.view.js';
import { mountVaultMcpView } from './views/vault-mcp.view.js';
import { mountNodeHarnessView } from './views/node-harness.view.js';
import { mountSwarmControlView } from './views/swarm-control.view.js';
import { applyAppearanceSettings, mountSettingsView } from './views/settings.view.js';
import { mountWorkspaceSettingsView } from './views/workspace-settings.view.js';
import { mountAutomationsStudioView } from './views/automations-studio.view.js';
import { openCommandPalette } from './components/shell/command-palette.js';
import { matchesShortcut, resolveShortcuts } from './components/core/keyboard-shortcuts.js';
import { openAutomationsModal as openAutomationsDialog } from './components/automations/automations-modal.js';
import { renderSidebarConversations as renderConversationsList, renderSidebarQuickChats as renderQuickChatsList } from './components/shell/sidebar-background-tasks.js';
import { openAddProjectModal } from './components/modals/workspace-modals.js';
import { mountWindowControls } from './components/shell/window-controls.js';
import { authedFetch, authedInvokeIpc, initAuthClient, openDaemonEventStream } from './components/core/auth-client.js';
import { mountProjectBar } from './components/shell/project-bar.js';
import { loadLastModelSelection } from './components/harness/harness-draft-store.js';
import { createChatTabsManager } from './components/shell/chat-tabs-manager.js';
import { openPopoutWindowForWorkspace, parseInitialUrlParams, refreshShellTelemetry, showCrossProjectApprovalsModal, syncPooledActivity } from './components/shell/shell-bootstrap.js';
import { createWorkspaceNavController } from './components/shell/shell-workspace-nav.js';
import { createShellNavHistory } from './components/shell/shell-nav-history.js';
import { openTerminalPopupModal } from './components/modals/terminal-popup-modal.js';
import { mountNotificationCenter } from './components/shell/notification-center.js';
import { bindAutoInputTooltips } from './components/core/input-tooltip.helper.js';
import { checkStartupUpdateBadge } from './components/modals/release-overview-modal.js';

const VIEW_MOUNTERS = { launchpad: mountLaunchpadView, dag: mountDagCanvasView, provenance: mountProvenanceBlameView, finops: mountFinOpsHardwareView, vault: mountVaultMcpView, swarms: mountSwarmControlView, automations: mountAutomationsStudioView, harness: mountNodeHarnessView, settings: mountSettingsView, 'workspace-settings': mountWorkspaceSettingsView };
const VIEW_ORDER = ['dag', 'provenance', 'finops', 'vault', 'swarms', 'automations'];
const CONV_PANEL_VIEWS = new Set(['dag', 'harness', 'swarms']);
const GLOBAL_IPC_NO_WS = new Set(['workspace:openPooled', 'workspace:closePooled', 'workspace:listOpen', 'workspace:getActivity', 'approvals:listPending', 'workspace:listRegistry', 'workspace:switchProject', 'project:openOrCreate', 'release:checkUpdates', 'release:dismissUpdate', 'release:listBackups', 'release:createBackup', 'release:stageRestore', 'release:cancelPendingRestore', 'diagnostics:buildBugReport']);
const VIEW_TITLES = { launchpad: 'Home', dag: 'Graph', provenance: 'Provenance', finops: 'Usage', vault: 'Tools', swarms: 'Swarms', automations: 'Automations', settings: 'Settings', 'workspace-settings': 'Settings' };

/** Invokes a typed control-plane IPC channel over `POST /api/ipc` with Bearer/cookie auth. */
export const invokeIpc = authedInvokeIpc;

/** Displays a transient notification toast in `#toast-root`. */
export function showToast(message, kind = 'info') {
  const root = typeof document !== 'undefined' ? document.getElementById('toast-root') : null;
  if (!root) return;
  const item = Object.assign(document.createElement('div'), { className: kind === 'error' ? 'toast is-error' : 'toast', textContent: String(message) });
  root.appendChild(item); setTimeout(() => item.remove(), 3600);
}

/** Creates the Matrix shell controller bound to the active DOM document. */
export function createAppController() {
  const lastSel = loadLastModelSelection(), state = {
    activeView: 'launchpad', conversations: [], workspaceId: '', workspaceDir: '', workspaceName: '', detectedStack: [], isPopout: false, vcsKind: 'git', recentWorkspaces: [], workspaceFiles: [], workspaceFolders: [], openWorkspaces: [], pendingApprovals: [],
    settings: null, highlightedNodeId: null, hardware: null, finops: null, activeProvider: lastSel?.provider || 'gemini', activeModelId: lastSel?.modelId || 'gemini-2.5-pro', activeModel: lastSel?.activeModel || 'Gemini 2.5 Pro', thinkingLevel: lastSel?.thinkingLevel || 'auto', orchestration: null,
    selectedNodeId: null, selectedNodeLabel: '', selectedNodePhase: 'IDLE', harnessTarget: null, quickChatConversations: [], syncHarnessModel: null, syncLlmSwitcher: null, activeHarnessCleanup: null, vaultTab: null,
  };
  let telemetryTimer = null, projectBar = null, chatTabs = null, workspaceNav = null, navHistory = null, manualPanelOverride = null, explicitHarnessTarget = false, pendingTabSelect = null;
  const els = Object.fromEntries([
    'main-view', 'project-bar', 'hardware-pill', 'spend-ticker', 'workspace-badge', 'vcs-badge', 'sidebar-conversations',
    'sidebar-quick-chats', 'new-quick-chat-btn', 'automations-rail-btn', 'refresh-telemetry-btn', 'workspace-switcher-btn', 'workspace-settings-btn', 'new-conversation-btn',
    'settings-btn', 'keys-rail-btn', 'dock-toggle-btn', 'sidebar-rail', 'sidebar-collapse-btn', 'conversations-panel', 'cmdk-btn', 'crumb-workspace', 'crumb-node', 'crumb-phase',
    'chats-rail-btn', 'chats-rail-badge', 'nav-back-btn', 'nav-forward-btn', 'return-chat-wrap',
    'sidebar-runtime-label', 'os-latency', 'os-engine-status', 'os-engine-dot', 'sb-engine-btn', 'sb-hw-btn', 'sb-spend-btn',
  ].map((id) => [id, document.getElementById(id)]));
  const railButtons = Array.from(document.querySelectorAll('#sidebar-rail [data-view]'));
  const setText = (id, text) => { if (els[id]) els[id].textContent = String(text); };
  const safe = async (fn, errMsg) => { try { await fn(); } catch (err) { if (errMsg) showToast(err instanceof Error ? errMsg.message : errMsg, 'error'); } };
  const scopedIpc = (ch, pl, wsId) => authedInvokeIpc(ch, pl, wsId === null ? undefined : (wsId ?? (GLOBAL_IPC_NO_WS.has(ch) ? undefined : state.workspaceId || undefined)));

  function syncConvPanelVisibility(viewName) {
    const panel = els['conversations-panel'];
    if (!panel) return;
    const shouldShow = manualPanelOverride !== null ? manualPanelOverride : CONV_PANEL_VIEWS.has(viewName);
    panel.hidden = !shouldShow;
    els['sidebar-collapse-btn']?.setAttribute('aria-expanded', String(shouldShow));
  }

  function syncCrumbs() {
    const parts = String(state.workspaceDir || '').split(/[\\/]/).filter(Boolean);
    const isImp = state.activeView === 'harness' && state.harnessTarget?.mode === 'quick_chat';
    const conv = isImp ? state.quickChatConversations.find((c) => c.id === state.harnessTarget.conversationId) : null;
    setText('crumb-workspace', state.workspaceName || parts[parts.length - 1] || 'No Project');
    const nodeText = state.activeView === 'harness' ? (isImp ? (conv?.title || state.harnessTarget.conversationId || 'Quick Chat') : (state.selectedNodeLabel || chatTabs?.getOpenTabs?.(state.workspaceId)?.activeTab?.title || state.selectedNodeId || 'Chat')) : state.activeView === 'vault' && state.vaultTab === 'vault' ? 'Keys' : (VIEW_TITLES[state.activeView] || 'Home');
    setText('crumb-node', nodeText);
    setText('crumb-phase', (state.activeView === 'settings' || state.activeView === 'workspace-settings') ? 'CONFIG' : state.activeView === 'swarms' ? 'SWARM' : state.activeView === 'automations' ? 'STUDIO' : isImp ? 'ISOLATED' : (state.selectedNodePhase || 'IDLE'));
  }

  const renderSidebarConversations = () => renderConversationsList(els['sidebar-conversations'], { state, ctx, openNodeHarness, loadHealth, switchView });
  const renderSidebarQuickChats = () => renderQuickChatsList(els['sidebar-quick-chats'], { state, ctx, openQuickChatHarness, refreshQuickChats, switchView });

  function applyWorkspaceContext(data) {
    if (!data) return;
    if (data.workspaceId !== undefined) state.workspaceId = data.workspaceId || '';
    if (data.workspaceDir !== undefined) {
      if (data.workspaceDir !== state.workspaceDir && data.workspaceId === undefined) state.workspaceId = '';
      Object.assign(state, { workspaceDir: data.workspaceDir || '', workspaceName: data.workspaceName || '', vcsKind: data.vcsKind || 'none' });
    } else for (const k of ['workspaceName', 'vcsKind']) if (data[k]) state[k] = data[k];
    for (const k of ['recentWorkspaces', 'workspaceFiles', 'workspaceFolders', 'detectedStack']) if (Array.isArray(data[k])) state[k] = data[k];
    if (data.settings) { state.settings = data.settings; state.orchestration = data.settings.orchestration || null; applyAppearanceSettings(data.settings); syncTelemetryInterval(); }
    if (els['workspace-badge']) { const p = String(state.workspaceDir || '').split(/[\\/]/).filter(Boolean); els['workspace-badge'].textContent = state.workspaceName || p[p.length - 1] || 'No Project'; els['workspace-badge'].title = state.workspaceDir || 'No project workspace open'; }
    if (els['workspace-settings-btn']) els['workspace-settings-btn'].disabled = !state.workspaceDir;
    setText('vcs-badge', state.workspaceDir ? state.vcsKind : '—');
    syncCrumbs(); projectBar?.render?.(); navHistory?.syncUi?.();
  }

  const refreshTopTelemetry = () => refreshShellTelemetry(ctx, els, setText);
  function syncTelemetryInterval() {
    if (telemetryTimer) clearInterval(telemetryTimer);
    telemetryTimer = setInterval(() => { void refreshTopTelemetry(); void syncPooledActivity(ctx, projectBar); }, Math.max(1000, Number(state.settings?.telemetryPollIntervalMs ?? 10000)));
  }

  const syncHarnessHeaderFromActiveTab = () => {
    const tab = chatTabs?.getOpenTabs?.(state.workspaceId)?.activeTab;
    if (!tab) return;
    const conv = tab.mode === 'project' ? state.conversations.find((n) => n.id === tab.nodeId) : null;
    if (tab.mode === 'project') Object.assign(state, { selectedNodeId: tab.nodeId, selectedNodeLabel: conv?.data?.label || tab.title || tab.nodeId, selectedNodePhase: conv?.data?.phase || state.selectedNodePhase || 'EXECUTE' });
    else Object.assign(state, { selectedNodeId: null, selectedNodeLabel: tab.title || tab.conversationId || 'Quick Chat', selectedNodePhase: 'ISOLATED' });
  };
  async function switchView(viewName) {
    if (state.activeView === 'harness' || state.activeHarnessCleanup) { state.activeHarnessCleanup?.(); state.activeHarnessCleanup = null; }
    if (viewName !== 'harness') chatTabs?.detach?.();
    if (state.activeViewCleanup) { state.activeViewCleanup(); state.activeViewCleanup = null; }
    const targetView = VIEW_MOUNTERS[viewName] ? viewName : 'launchpad';
    state.activeView = targetView;
    const isKeys = targetView === 'vault' && state.vaultTab === 'vault';
    for (const btn of railButtons) { const dv = btn.dataset.view; btn.dataset.active = String(isKeys ? dv === 'keys' : (dv === targetView && !isKeys)); }
    syncConvPanelVisibility(targetView); renderSidebarQuickChats(); syncCrumbs();
    if (els['main-view']) {
      if (targetView === 'harness' && chatTabs) {
        let opened = false;
        if (pendingTabSelect) {
          const sel = pendingTabSelect; pendingTabSelect = null; explicitHarnessTarget = false;
          opened = sel.key ? await chatTabs.selectTabByKey(sel.wsId || state.workspaceId, sel.key) : false;
          if (!opened && sel.harnessTarget) { state.harnessTarget = { ...sel.harnessTarget }; if (sel.harnessTarget.nodeId) state.selectedNodeId = sel.harnessTarget.nodeId; await chatTabs.openTab({ workspaceId: state.workspaceId || sel.wsId, ...sel.harnessTarget }); opened = true; }
          if (!opened) opened = await chatTabs.restoreActiveTabs(state.workspaceId);
        } else if (explicitHarnessTarget && state.harnessTarget) {
          explicitHarnessTarget = false; await chatTabs.openTab({ workspaceId: state.workspaceId, ...state.harnessTarget }); opened = true;
        } else {
          opened = await chatTabs.restoreActiveTabs(state.workspaceId);
          if (!opened && state.harnessTarget) { await chatTabs.openTab({ workspaceId: state.workspaceId, ...state.harnessTarget }); opened = true; }
        }
        if (!opened) return switchView(state.workspaceDir ? 'dag' : 'launchpad');
        syncHarnessHeaderFromActiveTab(); syncCrumbs();
      } else { els['main-view'].replaceChildren(); await VIEW_MOUNTERS[targetView](els['main-view'], ctx); }
    }
    const tabKey = targetView === 'harness' ? (chatTabs?.getOpenTabs?.(state.workspaceId)?.primaryKey || null) : null;
    navHistory?.record({ view: targetView, vaultTab: targetView === 'vault' ? state.vaultTab : null, workspaceId: state.workspaceId, harnessTarget: targetView === 'harness' ? state.harnessTarget : null, tabKey });
    navHistory?.syncUi?.();
  }

  const openVaultTab = (tabId) => { state.vaultTab = tabId || 'mcp'; return switchView('vault'); };
  const setSelectedNodeInfo = (info) => { Object.assign(state, { selectedNodeId: info?.id || null, selectedNodeLabel: info?.label || info?.title || '', selectedNodePhase: info?.phase || 'IDLE' }); syncCrumbs(); navHistory?.syncUi?.(); };
  const jumpToDagNode = (nodeId) => { state.highlightedNodeId = nodeId || null; void switchView('dag'); };
  const openNodeHarness = async (nodeId, title = '') => {
    if (state.workspaceDir && !state.conversations.some((n) => n.id === nodeId)) await loadHealth();
    const known = state.conversations.find((n) => n.id === nodeId), resolvedTitle = title || known?.data?.label || '';
    if (state.selectedNodeId !== nodeId || resolvedTitle) Object.assign(state, { selectedNodeLabel: resolvedTitle, selectedNodePhase: known?.data?.phase || 'DESIGN' });
    Object.assign(state, { harnessTarget: { mode: 'project', nodeId, ...(resolvedTitle ? { title: resolvedTitle } : {}) }, selectedNodeId: nodeId });
    explicitHarnessTarget = true; renderSidebarConversations(); return switchView('harness');
  };
  const openQuickChatHarness = async (conversationId, title = '') => {
    if (!state.quickChatConversations.some((c) => c.id === conversationId)) await refreshQuickChats();
    const known = state.quickChatConversations.find((c) => c.id === conversationId), resolvedTitle = title || known?.title || '';
    state.harnessTarget = { mode: 'quick_chat', conversationId, ...(resolvedTitle ? { title: resolvedTitle } : {}) };
    explicitHarnessTarget = true; return switchView('harness');
  };
  const selectChatTab = (wsId, key, harnessTarget = null) => { pendingTabSelect = { wsId, key, harnessTarget }; return switchView('harness'); };
  const openChatsView = () => {
    if (chatTabs?.getOpenTabs?.(state.workspaceId)?.tabs?.length > 0) { explicitHarnessTarget = false; return switchView('harness'); }
    if (state.harnessTarget) return switchView('harness');
    if (state.conversations.length > 0) return openNodeHarness(state.conversations[0].id);
    if (state.quickChatConversations.length > 0) return openQuickChatHarness(state.quickChatConversations[0].id);
    showToast('No open chats yet — start a conversation or quick chat');
    manualPanelOverride = true; syncConvPanelVisibility(state.activeView);
  };

  const loadHealth = () => safe(async () => {
    if (!state.workspaceDir) {
      const health = await (await authedFetch('/api/health')).json();
      if (health?.workspaceDir && !state.workspaceName) applyWorkspaceContext({ workspaceDir: health.workspaceDir });
    }
    if (state.workspaceDir) {
      const g = await scopedIpc('dag:getWorkspaceGraph', {}).catch(() => null);
      state.conversations = Array.isArray(g?.nodes) ? g.nodes.filter((n) => !String(n.id).startsWith('sub-') && n.type !== 'MemoryADRNode' && n.type !== 'DeadEndNode' && n.type !== 'CommitProvenanceNode') : [];
    } else state.conversations = [];
    renderSidebarConversations(); syncCrumbs();
  }, 'Failed to load workspace health');

  const loadWorkspaceContext = () => safe(async () => {
    const wsCtx = await scopedIpc('workspace:getContext');
    state.workspaceFolders = Array.isArray(wsCtx?.workspaceFolders) ? wsCtx.workspaceFolders : [];
    applyWorkspaceContext(wsCtx);
  }, 'Failed to load workspace context');

  const switchWorkspace = (dirOrId, opts = {}) => safe(() => workspaceNav.switchWorkspace(dirOrId, opts), 'Failed to switch workspace');
  const refreshQuickChats = () => safe(async () => { const r = await scopedIpc('quickChat:list', { includeArchived: false }); state.quickChatConversations = Array.isArray(r?.active) ? r.active : []; renderSidebarQuickChats(); syncCrumbs(); if (state.activeView === 'harness') void chatTabs?.render?.(); });
  const openSettingsDrawer = () => switchView('settings');
  const createQuickChat = () => safe(async () => { const r = await scopedIpc('quickChat:create', { provider: state.activeProvider, modelId: state.activeModelId, apiKeyId: state.activeApiKeyId ?? null, thinkingLevel: state.thinkingLevel }); await refreshQuickChats(); if (r?.conversation?.id) await openQuickChatHarness(r.conversation.id); }, 'Failed to create quick chat');
  const createNewConversation = () => safe(async () => {
    if (!state.workspaceDir) { showToast('Open a project workspace first', 'error'); return; }
    const res = await scopedIpc('conversation:createNode', { title: `Conversation ${state.conversations.length + 1}`, phase: 'DESIGN', parentNodeId: null, provider: state.activeProvider, modelId: state.activeModelId, apiKeyId: state.activeApiKeyId ?? null, thinkingLevel: state.thinkingLevel });
    await loadHealth(); if (res?.node?.id) await openNodeHarness(res.node.id);
  }, 'Failed to create conversation');
  const toggleConvPanel = () => { const p = els['conversations-panel']; if (!p) return; manualPanelOverride = p.hidden; syncConvPanelVisibility(state.activeView); };

  const ctx = {
    invokeIpc: scopedIpc, authedFetch, state, jumpToDagNode, refreshTopTelemetry, syncTelemetryInterval, showToast, switchView, switchWorkspace, setSelectedNodeInfo,
    applyWorkspaceContext, loadWorkspaceContext, refreshWorkspaceHealth: () => Promise.all([loadHealth(), syncPooledActivity(ctx, projectBar)]),
    openSettingsDrawer, openNodeHarness, openQuickChatHarness, openChatsView, navBack: () => navHistory?.goBack(), navForward: () => navHistory?.goForward(), createNewConversation, createQuickChat, openVaultTab,
    toggleDock: () => openTerminalPopupModal(ctx), toggleConvPanel,
    openAutomationsModal: (nodeId) => openAutomationsDialog(ctx, nodeId ?? state.selectedNodeId, () => (state.activeView === 'dag' ? switchView('dag') : undefined)), refreshQuickChats,
  };

  mountWindowControls();
  chatTabs = createChatTabsManager(els['main-view'], {
    ctx, mountHarness: mountNodeHarnessView,
    onTabsChanged: () => navHistory?.syncUi?.(),
    onTabActivated: (tab) => { syncHarnessHeaderFromActiveTab(); syncCrumbs(); navHistory?.record({ view: 'harness', workspaceId: state.workspaceId, harnessTarget: tab.mode === 'quick_chat' ? { mode: 'quick_chat', conversationId: tab.conversationId } : { mode: 'project', nodeId: tab.nodeId }, tabKey: tab.key }); navHistory?.syncUi?.(); },
  });
  navHistory = createShellNavHistory({ state, els, chatTabs, switchView, openVaultTab, openChatsView, selectChatTab, switchWorkspace });
  workspaceNav = createWorkspaceNavController({
    state, scopedIpc, applyWorkspaceContext, loadWorkspaceContext, loadHealth,
    syncActivity: () => syncPooledActivity(ctx, projectBar),
    refreshTopTelemetry, switchView, openNodeHarness, openQuickChatHarness, chatTabs, showToast,
  });
  projectBar = mountProjectBar(els['project-bar'], {
    state, onSelectWorkspace: (w) => switchWorkspace(w.workspaceId || w.workspaceDir), onOpenNew: () => openAddProjectModal(ctx),
    onPopoutWorkspace: (w) => openPopoutWindowForWorkspace(w), onCloseWorkspace: (w) => safe(() => workspaceNav.closeWorkspace(w), 'Failed to close workspace'),
    onShowApprovals: (list) => showCrossProjectApprovalsModal(ctx, list, { onJumpToApproval: (ap) => (ap.workspaceId && ap.workspaceId !== state.workspaceId ? switchWorkspace(ap.workspaceId, { nodeId: ap.nodeId }) : openNodeHarness(ap.nodeId)) }),
  });

  for (const btn of railButtons) btn.addEventListener('click', () => {
    const v = btn.dataset.view || 'launchpad';
    if (v === 'harness') { void openChatsView(); return; }
    if (v === 'keys') { void openVaultTab('vault'); return; }
    if (v === 'vault') { state.vaultTab = 'mcp'; }
    void switchView(v);
  });
  for (const [id, fn] of [
    ['refresh-telemetry-btn', refreshTopTelemetry], ['workspace-switcher-btn', () => openCommandPalette(ctx, { initialPrefix: '#' })],
    ['workspace-settings-btn', () => { state.settingsScope = 'project'; state.settingsTab = 'workspace-policy'; return switchView('settings'); }], ['new-conversation-btn', createNewConversation],
    ['new-quick-chat-btn', createQuickChat], ['cmdk-btn', () => openCommandPalette(ctx)],
    ['dock-toggle-btn', () => openTerminalPopupModal(ctx)], ['sidebar-collapse-btn', toggleConvPanel],
    ['sb-engine-btn', () => openVaultTab('vault')], ['sb-hw-btn', () => switchView('finops')], ['sb-spend-btn', () => switchView('finops')],
  ]) els[id]?.addEventListener('click', () => { void fn(); });

  window.addEventListener('keydown', (ev) => {
    if (typeof document !== 'undefined' && document.body?.dataset?.recordingShortcut === 'true') return;
    const sc = resolveShortcuts(state.settings);
    if (matchesShortcut(ev, sc.palette)) { ev.preventDefault(); void openCommandPalette(ctx); return; }
    if (matchesShortcut(ev, sc.sidebar)) { ev.preventDefault(); toggleConvPanel(); return; }
    if (matchesShortcut(ev, sc.terminal)) { ev.preventDefault(); openTerminalPopupModal(ctx); return; }
    if (matchesShortcut(ev, sc.settings)) { ev.preventDefault(); void switchView('settings'); return; }
    if (matchesShortcut(ev, sc.launchpad)) { ev.preventDefault(); void switchView('launchpad'); return; }
    if (matchesShortcut(ev, sc.chats)) { ev.preventDefault(); void openChatsView(); return; }
    if (matchesShortcut(ev, sc.navBack)) { ev.preventDefault(); void navHistory?.goBack(); return; }
    if (matchesShortcut(ev, sc.navForward)) { ev.preventDefault(); void navHistory?.goForward(); return; }
    if (matchesShortcut(ev, sc.keys)) { ev.preventDefault(); void openVaultTab('vault'); return; }
    if (matchesShortcut(ev, sc.dag)) { ev.preventDefault(); void switchView('dag'); return; }
    if (matchesShortcut(ev, sc.provenance)) { ev.preventDefault(); void switchView('provenance'); return; }
    if (matchesShortcut(ev, sc.finops)) { ev.preventDefault(); void switchView('finops'); return; }
    if (matchesShortcut(ev, sc.vault)) { ev.preventDefault(); state.vaultTab = 'mcp'; void switchView('vault'); return; }
    if (matchesShortcut(ev, sc.swarms)) { ev.preventDefault(); void switchView('swarms'); return; }
    if (matchesShortcut(ev, sc.automations)) { ev.preventDefault(); void switchView('automations'); }
  });

  let pooledActivityTimer = null;
  const scheduleSyncPooledActivity = () => {
    if (pooledActivityTimer) return;
    pooledActivityTimer = setTimeout(() => { pooledActivityTimer = null; void syncPooledActivity(ctx, projectBar); }, 200);
  };
  let unsubDaemonStream = null;
  const notifCenter = mountNotificationCenter(typeof document !== 'undefined' ? document.getElementById('notification-bell-btn') : null, ctx);
  const unbindAutoTooltips = typeof document !== 'undefined' ? bindAutoInputTooltips(document) : null;
  void initAuthClient().then(async () => {
    state.daemonSseActive = true;
    unsubDaemonStream = openDaemonEventStream((evt) => {
      if (evt?.topic?.startsWith?.('notification.')) { void notifCenter.handleEvent(evt); return; }
      if (evt?.topic === 'task.updated' || evt?.topic?.startsWith?.('swarm.') || evt?.topic?.startsWith?.('automation.')) {
        const name = evt.topic === 'task.updated' ? 'matrix:task-updated' : evt.topic.startsWith('automation.') ? 'matrix:automation-event' : 'matrix:swarm-event';
        if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(name, { detail: evt }));
        return;
      }
      scheduleSyncPooledActivity();
    }, ['workspace.*', 'turn.*', 'approval.*', 'file_lease.*', 'task.updated', 'swarm.*', 'automation.*', 'notification.*']);
    void notifCenter.refresh();
    const init = parseInitialUrlParams(typeof window !== 'undefined' ? window.location.search : '');
    state.isPopout = Boolean(init.popout);
    if (state.isPopout && typeof document !== 'undefined') document.documentElement.dataset.popout = 'true';
    if (init.workspaceId) await switchWorkspace(init.workspaceId, { skipViewSwitch: true });
    await Promise.all([...(init.workspaceId ? [] : [loadHealth(), loadWorkspaceContext()]), refreshQuickChats(), syncPooledActivity(ctx, projectBar)]);
    syncTelemetryInterval();
    checkStartupUpdateBadge(ctx, document.getElementById('sb-update-btn'));
    if (init.nodeId) await openNodeHarness(init.nodeId);
    else await Promise.all([refreshTopTelemetry(), switchView(init.view || (state.workspaceDir && state.settings?.defaultStartView === 'dag' ? 'dag' : 'launchpad'))]);
  }).catch((err) => {
    console.error('[app-shell] initAuthClient failed:', err);
    showToast(err instanceof Error ? err.message : String(err), 'error');
  });
  return { state, switchView, switchWorkspace, refreshTopTelemetry, refreshWorkspaceHealth: ctx.refreshWorkspaceHealth, loadWorkspaceContext, refreshQuickChats, dispose: () => { if (pooledActivityTimer) clearTimeout(pooledActivityTimer); unsubDaemonStream?.(); unbindAutoTooltips?.(); notifCenter.dispose(); navHistory?.dispose?.(); chatTabs?.dispose?.(); } };
}
if (typeof document !== 'undefined') { if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => { createAppController(); }, { once: true }); else createAppController(); }
