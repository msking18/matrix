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
import { openCommandPalette } from './components/command-palette.js';
import { openAutomationsModal as openAutomationsDialog } from './components/automations-modal.js';
import { renderSidebarConversations as renderConversationsList, renderSidebarQuickChats as renderQuickChatsList } from './components/sidebar-background-tasks.js';
import { openAddProjectModal } from './components/workspace-modals.js';
import { mountWindowControls } from './components/window-controls.js';
import { authedFetch, authedInvokeIpc, initAuthClient, openDaemonEventStream } from './components/auth-client.js';
import { mountProjectBar } from './components/project-bar.js';
import { loadLastModelSelection } from './components/harness-draft-store.js';
import { createChatTabsManager } from './components/chat-tabs-manager.js';
import { openPopoutWindowForWorkspace, parseInitialUrlParams, refreshShellTelemetry, showCrossProjectApprovalsModal, syncPooledActivity } from './components/shell-bootstrap.js';
import { createWorkspaceNavController } from './components/shell-workspace-nav.js';
import { openTerminalPopupModal } from './components/terminal-popup-modal.js';
import { mountNotificationCenter } from './components/notification-center.js';

const VIEW_MOUNTERS = { launchpad: mountLaunchpadView, dag: mountDagCanvasView, provenance: mountProvenanceBlameView, finops: mountFinOpsHardwareView, vault: mountVaultMcpView, swarms: mountSwarmControlView, automations: mountAutomationsStudioView, harness: mountNodeHarnessView, settings: mountSettingsView, 'workspace-settings': mountWorkspaceSettingsView };
const VIEW_ORDER = ['dag', 'provenance', 'finops', 'vault', 'swarms', 'automations'];
const CONV_PANEL_VIEWS = new Set(['dag', 'harness', 'swarms']);
const GLOBAL_IPC_NO_WS = new Set(['workspace:openPooled', 'workspace:closePooled', 'workspace:listOpen', 'workspace:getActivity', 'approvals:listPending', 'workspace:listRegistry', 'workspace:switchProject', 'project:openOrCreate']);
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
    selectedNodeId: null, selectedNodeLabel: '', selectedNodePhase: 'IDLE', harnessTarget: null, impromptuConversations: [], syncHarnessModel: null, syncLlmSwitcher: null, activeHarnessCleanup: null, vaultTab: null,
  };
  let telemetryTimer = null, projectBar = null, chatTabs = null, workspaceNav = null, dockCtrl = null, manualPanelOverride = null;
  const els = Object.fromEntries([
    'main-view', 'project-bar', 'hardware-pill', 'spend-ticker', 'workspace-badge', 'vcs-badge', 'sidebar-conversations',
    'sidebar-quick-chats', 'new-quick-chat-btn', 'automations-rail-btn', 'refresh-telemetry-btn', 'workspace-switcher-btn', 'workspace-settings-btn', 'new-conversation-btn',
    'settings-btn', 'keys-rail-btn', 'dock-toggle-btn', 'sidebar-rail', 'sidebar-collapse-btn', 'conversations-panel', 'cmdk-btn', 'crumb-workspace', 'crumb-node', 'crumb-phase',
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
    const isImp = state.activeView === 'harness' && state.harnessTarget?.mode === 'impromptu';
    const conv = isImp ? state.impromptuConversations.find((c) => c.id === state.harnessTarget.conversationId) : null;
    setText('crumb-workspace', state.workspaceName || parts[parts.length - 1] || 'No Project');
    const nodeText = state.activeView === 'harness' ? (isImp ? (conv?.title || state.harnessTarget.conversationId || 'Quick Chat') : (state.selectedNodeLabel || state.selectedNodeId || 'Chat')) : state.activeView === 'vault' && state.vaultTab === 'vault' ? 'Keys' : (VIEW_TITLES[state.activeView] || 'Home');
    setText('crumb-node', nodeText);
    setText('crumb-phase', (state.activeView === 'settings' || state.activeView === 'workspace-settings') ? 'CONFIG' : state.activeView === 'swarms' ? 'SWARM' : state.activeView === 'automations' ? 'STUDIO' : isImp ? 'ISOLATED' : (state.selectedNodePhase || 'IDLE'));
  }

  const renderSidebarConversations = () => renderConversationsList(els['sidebar-conversations'], { state, ctx, openNodeHarness, loadHealth, switchView });
  const renderSidebarQuickChats = () => renderQuickChatsList(els['sidebar-quick-chats'], { state, ctx, openImpromptuHarness, refreshQuickChats, switchView });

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
    syncCrumbs(); projectBar?.render?.();
  }

  const refreshTopTelemetry = () => refreshShellTelemetry(ctx, els, setText);
  function syncTelemetryInterval() {
    if (telemetryTimer) clearInterval(telemetryTimer);
    telemetryTimer = setInterval(() => { void refreshTopTelemetry(); void syncPooledActivity(ctx, projectBar); }, Math.max(1000, Number(state.settings?.telemetryPollIntervalMs ?? 10000)));
  }

  async function switchView(viewName) {
    if (state.activeView === 'harness' || state.activeHarnessCleanup) { state.activeHarnessCleanup?.(); state.activeHarnessCleanup = null; }
    if (viewName !== 'harness') chatTabs?.dispose?.();
    if (state.activeViewCleanup) { state.activeViewCleanup(); state.activeViewCleanup = null; }
    const targetView = VIEW_MOUNTERS[viewName] ? viewName : 'launchpad';
    state.activeView = targetView;
    const isKeys = targetView === 'vault' && state.vaultTab === 'vault';
    for (const btn of railButtons) {
      const dv = btn.dataset.view;
      btn.dataset.active = String(isKeys ? dv === 'keys' : (dv === targetView && !isKeys));
    }
    syncConvPanelVisibility(targetView); renderSidebarQuickChats(); syncCrumbs();
    if (!els['main-view']) return;
    if (targetView === 'harness' && chatTabs && state.harnessTarget) { await chatTabs.openTab({ workspaceId: state.workspaceId, ...state.harnessTarget }); return; }
    els['main-view'].replaceChildren();
    await VIEW_MOUNTERS[targetView](els['main-view'], ctx);
  }

  const openVaultTab = (tabId) => { state.vaultTab = tabId || 'mcp'; return switchView('vault'); };
  const setSelectedNodeInfo = (info) => { Object.assign(state, { selectedNodeId: info?.id || null, selectedNodeLabel: info?.label || info?.title || '', selectedNodePhase: info?.phase || 'IDLE' }); syncCrumbs(); };
  const jumpToDagNode = (nodeId) => { state.highlightedNodeId = nodeId || null; void switchView('dag'); };
  const openNodeHarness = (nodeId) => { if (state.selectedNodeId !== nodeId) Object.assign(state, { selectedNodeLabel: '', selectedNodePhase: 'EXECUTE' }); Object.assign(state, { harnessTarget: { mode: 'project', nodeId }, selectedNodeId: nodeId }); renderSidebarConversations(); return switchView('harness'); };
  const openImpromptuHarness = (conversationId) => { state.harnessTarget = { mode: 'impromptu', conversationId }; return switchView('harness'); };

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
  const refreshQuickChats = () => safe(async () => { const r = await scopedIpc('impromptu:list', { includeArchived: false }); state.impromptuConversations = Array.isArray(r?.active) ? r.active : []; renderSidebarQuickChats(); });
  const openSettingsDrawer = () => switchView('settings');
  const createQuickChat = () => safe(async () => { const r = await scopedIpc('impromptu:create', { provider: state.activeProvider, modelId: state.activeModelId, apiKeyId: state.activeApiKeyId ?? null, thinkingLevel: state.thinkingLevel }); await refreshQuickChats(); if (r?.conversation?.id) await openImpromptuHarness(r.conversation.id); }, 'Failed to create quick chat');
  const createNewConversation = () => safe(async () => {
    if (!state.workspaceDir) { showToast('Open a project workspace first', 'error'); return; }
    const res = await scopedIpc('conversation:createNode', { title: `Conversation ${state.conversations.length + 1}`, phase: 'DESIGN', parentNodeId: null, provider: state.activeProvider, modelId: state.activeModelId, apiKeyId: state.activeApiKeyId ?? null, thinkingLevel: state.thinkingLevel });
    await loadHealth(); if (res?.node?.id) await openNodeHarness(res.node.id);
  }, 'Failed to create conversation');
  const toggleConvPanel = () => { const p = els['conversations-panel']; if (!p) return; manualPanelOverride = p.hidden; syncConvPanelVisibility(state.activeView); };

  const ctx = {
    invokeIpc: scopedIpc, authedFetch, state, jumpToDagNode, refreshTopTelemetry, syncTelemetryInterval, showToast, switchView, switchWorkspace, setSelectedNodeInfo,
    applyWorkspaceContext, loadWorkspaceContext, refreshWorkspaceHealth: () => Promise.all([loadHealth(), syncPooledActivity(ctx, projectBar)]),
    openSettingsDrawer, openNodeHarness, openImpromptuHarness, createNewConversation, createQuickChat, openVaultTab,
    toggleDock: () => openTerminalPopupModal(ctx), toggleConvPanel,
    openAutomationsModal: (nodeId) => openAutomationsDialog(ctx, nodeId ?? state.selectedNodeId, () => (state.activeView === 'dag' ? switchView('dag') : undefined)), refreshQuickChats,
  };

  mountWindowControls();
  chatTabs = createChatTabsManager(els['main-view'], { ctx, mountHarness: mountNodeHarnessView });
  workspaceNav = createWorkspaceNavController({
    state, scopedIpc, applyWorkspaceContext, loadWorkspaceContext, loadHealth,
    syncActivity: () => syncPooledActivity(ctx, projectBar),
    refreshTopTelemetry, switchView, openNodeHarness, openImpromptuHarness, chatTabs, showToast,
  });
  projectBar = mountProjectBar(els['project-bar'], {
    state, onSelectWorkspace: (w) => switchWorkspace(w.workspaceId || w.workspaceDir), onOpenNew: () => openAddProjectModal(ctx),
    onPopoutWorkspace: (w) => openPopoutWindowForWorkspace(w), onCloseWorkspace: (w) => safe(() => workspaceNav.closeWorkspace(w), 'Failed to close workspace'),
    onShowApprovals: (list) => showCrossProjectApprovalsModal(ctx, list, { onJumpToApproval: (ap) => (ap.workspaceId && ap.workspaceId !== state.workspaceId ? switchWorkspace(ap.workspaceId, { nodeId: ap.nodeId }) : openNodeHarness(ap.nodeId)) }),
  });

  for (const btn of railButtons) btn.addEventListener('click', () => {
    const v = btn.dataset.view || 'launchpad';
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
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey && ev.key.toLowerCase() === 'k') { ev.preventDefault(); void openCommandPalette(ctx); return; }
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey && ev.key.toLowerCase() === 'b') { ev.preventDefault(); toggleConvPanel(); return; }
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey && ev.key === '`') { ev.preventDefault(); openTerminalPopupModal(ctx); return; }
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey && ev.key === ',') { ev.preventDefault(); void switchView('settings'); return; }
    if (!ev.ctrlKey || ev.altKey || ev.shiftKey) return;
    if (ev.key === '0') { ev.preventDefault(); void switchView('launchpad'); return; }
    if (ev.key === '7') { ev.preventDefault(); void openVaultTab('vault'); return; }
    const idx = Number(ev.key) - 1;
    if (idx >= 0 && idx < VIEW_ORDER.length) { ev.preventDefault(); if (VIEW_ORDER[idx] === 'vault') state.vaultTab = 'mcp'; void switchView(VIEW_ORDER[idx]); }
  });

  let pooledActivityTimer = null;
  const scheduleSyncPooledActivity = () => {
    if (pooledActivityTimer) return;
    pooledActivityTimer = setTimeout(() => { pooledActivityTimer = null; void syncPooledActivity(ctx, projectBar); }, 200);
  };
  let unsubDaemonStream = null;
  const notifCenter = mountNotificationCenter(typeof document !== 'undefined' ? document.getElementById('notification-bell-btn') : null, ctx);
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
    if (init.nodeId) await openNodeHarness(init.nodeId);
    else await Promise.all([refreshTopTelemetry(), switchView(init.view || (state.workspaceDir && state.settings?.defaultStartView === 'dag' ? 'dag' : 'launchpad'))]);
  }).catch((err) => {
    console.error('[app-shell] initAuthClient failed:', err);
    showToast(err instanceof Error ? err.message : String(err), 'error');
  });
  return { state, switchView, switchWorkspace, refreshTopTelemetry, refreshWorkspaceHealth: ctx.refreshWorkspaceHealth, loadWorkspaceContext, refreshQuickChats, dispose: () => { if (pooledActivityTimer) clearTimeout(pooledActivityTimer); unsubDaemonStream?.(); notifCenter.dispose(); } };
}
if (typeof document !== 'undefined') document.addEventListener('DOMContentLoaded', () => { createAppController(); });
