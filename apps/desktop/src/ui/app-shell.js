/** @fileoverview Matrix UI application shell, IPC bridge, live telemetry header, and perspective router. */
import { mountLaunchpadView } from './views/launchpad.view.js';
import { mountDagCanvasView } from './views/dag-canvas.view.js';
import { mountProvenanceBlameView } from './views/provenance-blame.view.js';
import { mountFinOpsHardwareView } from './views/finops-hardware.view.js';
import { mountVaultMcpView } from './views/vault-mcp.view.js';
import { mountNodeHarnessView } from './views/node-harness.view.js';
import { applyAppearanceSettings, mountSettingsView } from './views/settings.view.js';
import { mountWorkspaceSettingsView } from './views/workspace-settings.view.js';
import { mountLlmSwitcher, openCommandPalette } from './components/llm-switcher.js';
import { openAutomationsModal as openAutomationsDialog } from './components/automations-modal.js';
import { mountSidebarBackgroundTasks, renderSidebarConversations as renderConversationsList, renderSidebarQuickChats as renderQuickChatsList } from './components/sidebar-background-tasks.js';
import { openWorkspaceSwitcherModal } from './components/workspace-modals.js';
import { mountWindowControls } from './components/window-controls.js';

const VIEW_MOUNTERS = { launchpad: mountLaunchpadView, dag: mountDagCanvasView, provenance: mountProvenanceBlameView, finops: mountFinOpsHardwareView, vault: mountVaultMcpView, harness: mountNodeHarnessView, settings: mountSettingsView, 'workspace-settings': mountWorkspaceSettingsView };
const VIEW_ORDER = ['dag', 'provenance', 'finops', 'vault'];

/** Invokes a typed control-plane IPC channel over `POST /api/ipc`. */
export async function invokeIpc(channel, payload) {
  const res = await fetch('/api/ipc', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel, payload }) });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || body.ok !== true) throw new Error(body?.error || `IPC call failed (${res.status})`);
  return body.result;
}

/** Displays a transient notification toast in `#toast-root`. */
export function showToast(message, kind = 'info') {
  const root = typeof document !== 'undefined' ? document.getElementById('toast-root') : null;
  if (!root) return;
  const item = Object.assign(document.createElement('div'), { className: kind === 'error' ? 'toast is-error' : 'toast', textContent: String(message) });
  root.appendChild(item); setTimeout(() => item.remove(), 3600);
}
function formatHardwarePill(hw) {
  if (!hw) return 'CPU -- | RAM -- | GPU --';
  if (hw.topBarPillText) return hw.topBarPillText;
  const g = Array.isArray(hw.gpus) && hw.gpus[0];
  return `CPU ${Math.round(hw.cpuUtilizationPct ?? 0)}% | RAM ${Math.round(hw.ramUsedMb ?? 0)} MB | ${g ? `GPU ${g.utilizationPct}% (${g.vramUsedMb}/${g.vramTotalMb} MB)` : 'GPU none'}`;
}

/** Creates the Matrix shell controller bound to the active DOM document. */
export function createAppController() {
  const state = {
    activeView: 'launchpad', conversations: [], workspaceDir: '', workspaceName: '', detectedStack: [],
    vcsKind: 'git', recentWorkspaces: [], workspaceFiles: [], workspaceFolders: [], settings: null, highlightedNodeId: null, hardware: null, finops: null,
    activeProvider: 'gemini', activeModelId: 'gemini-2.5-pro', activeModel: 'Gemini 2.5 Pro', thinkingLevel: 'auto', orchestration: null,
    selectedNodeId: null, selectedNodeLabel: '', selectedNodePhase: 'IDLE',
    harnessTarget: null, impromptuConversations: [], syncHarnessModel: null, syncLlmSwitcher: null, activeHarnessCleanup: null,
  };
  let telemetryTimer = null;
  const els = Object.fromEntries([
    'main-view', 'hardware-pill', 'spend-ticker', 'spend-bar-fill', 'workspace-badge', 'vcs-badge', 'sidebar-conversations',
    'sidebar-quick-chats', 'sidebar-tasks-list', 'clear-tasks-btn', 'new-quick-chat-btn', 'automations-rail-btn', 'refresh-telemetry-btn', 'workspace-switcher-btn', 'workspace-settings-btn', 'new-conversation-btn',
    'settings-btn', 'sidebar-rail', 'sidebar-collapse-btn', 'cmdk-btn', 'crumb-workspace', 'crumb-node', 'crumb-phase',
    'sidebar-runtime-label', 'sidebar-runtime-sub', 'os-latency', 'os-engine-status', 'llm-switcher-mount',
  ].map((id) => [id, document.getElementById(id)]));
  const railButtons = Array.from(document.querySelectorAll('.rail-btn[data-view]'));
  const setText = (id, text) => { if (els[id]) els[id].textContent = String(text); };
  const safe = async (fn, errMsg) => { try { await fn(); } catch (err) { if (errMsg) showToast(err instanceof Error ? err.message : errMsg, 'error'); } };

  function syncCrumbs() {
    const parts = String(state.workspaceDir || '').split(/[\\/]/).filter(Boolean);
    const isImp = state.activeView === 'harness' && state.harnessTarget?.mode === 'impromptu';
    const conv = isImp ? state.impromptuConversations.find((c) => c.id === state.harnessTarget.conversationId) : null;
    setText('crumb-workspace', state.workspaceName || parts[parts.length - 1] || 'No Project');
    const isWsSet = state.activeView === 'workspace-settings';
    setText('crumb-node', isWsSet ? 'Workspace Settings' : state.activeView === 'settings' ? 'Settings' : isImp ? (conv?.title || state.harnessTarget.conversationId || 'Quick Chat') : (state.selectedNodeLabel || state.selectedNodeId || 'Workspace Graph'));
    setText('crumb-phase', (state.activeView === 'settings' || isWsSet) ? 'CONFIG' : isImp ? 'ISOLATED' : (state.selectedNodePhase || 'IDLE'));
  }

  const renderSidebarConversations = () => renderConversationsList(els['sidebar-conversations'], { state, ctx, openNodeHarness, loadHealth, switchView });
  const renderSidebarQuickChats = () => renderQuickChatsList(els['sidebar-quick-chats'], { state, ctx, openImpromptuHarness, refreshQuickChats, switchView });
  function applyWorkspaceContext(data) {
    if (!data) return;
    if (data.workspaceDir !== undefined) Object.assign(state, { workspaceDir: data.workspaceDir || '', workspaceName: data.workspaceName || '', vcsKind: data.vcsKind || 'none' });
    else for (const k of ['workspaceName', 'vcsKind']) if (data[k]) state[k] = data[k];
    for (const k of ['recentWorkspaces', 'workspaceFiles', 'workspaceFolders', 'detectedStack']) if (Array.isArray(data[k])) state[k] = data[k];
    if (data.settings) { state.settings = data.settings; state.orchestration = data.settings.orchestration || null; applyAppearanceSettings(data.settings); syncTelemetryInterval(); }
    if (els['workspace-badge']) { const p = String(state.workspaceDir || '').split(/[\\/]/).filter(Boolean); els['workspace-badge'].textContent = state.workspaceName || p[p.length - 1] || 'No Project'; els['workspace-badge'].title = state.workspaceDir || 'No project workspace open'; }
    if (els['workspace-settings-btn']) els['workspace-settings-btn'].disabled = !state.workspaceDir;
    setText('vcs-badge', state.workspaceDir ? state.vcsKind : '—');
    syncCrumbs();
  }
  async function refreshTopTelemetry() {
    const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()), t0 = now(), isoDay = new Date().toISOString().slice(0, 10);
    const [hwRes, finRes] = await Promise.allSettled([invokeIpc('dashboard:getHardwareTelemetry'), invokeIpc('dashboard:getFinOpsSummary', { dateDay: isoDay, dateMonth: isoDay.slice(0, 7) })]);
    const ok = hwRes.status === 'fulfilled' || finRes.status === 'fulfilled';
    setText('os-latency', ok ? `LATENCY: ${Math.max(1, Math.round(now() - t0))}ms` : 'LATENCY: ERR');
    if (els['os-engine-status']) { els['os-engine-status'].className = ok ? 'badge badge-openai' : 'badge badge-danger'; els['os-engine-status'].textContent = ok ? 'CONTROL PLANE: ONLINE' : 'CONTROL PLANE: OFFLINE'; }
    if (hwRes.status === 'fulfilled') {
      const hw = (state.hardware = hwRes.value), loaded = Array.isArray(hw?.activeLocalModels) && hw.activeLocalModels[0];
      setText('hardware-pill', formatHardwarePill(hw));
      setText('sidebar-runtime-label', loaded ? `${loaded.runtime || 'Ollama'} · ${loaded.modelId || 'Loaded'}` : 'Local Runtime · Idle');
      setText('sidebar-runtime-sub', loaded ? `VRAM ${(Number(loaded.vramSizeMb || 0) / 1024).toFixed(1)} GB loaded` : Array.isArray(hw?.gpus) && hw.gpus[0] ? `VRAM ${Math.round(hw.gpus[0].vramUsedMb)}/${Math.round(hw.gpus[0].vramTotalMb)} MB` : 'No discrete GPU');
    }
    if (finRes.status === 'fulfilled') {
      state.finops = finRes.value;
      const daily = Number(finRes.value?.totals?.dailySpendUsd ?? 0), budget = Number(state.settings?.dailyBudgetUsd ?? 10);
      setText('spend-ticker', `$${daily.toFixed(4)} today`);
      if (els['spend-bar-fill']) els['spend-bar-fill'].style.width = daily <= 0 ? '0%' : `${Math.min(100, Math.max(4, Math.round((daily / Math.max(0.01, budget)) * 100)))}%`;
    }
  }
  function syncTelemetryInterval() {
    if (telemetryTimer) clearInterval(telemetryTimer);
    telemetryTimer = setInterval(() => { void refreshTopTelemetry(); }, Math.max(1000, Number(state.settings?.telemetryPollIntervalMs ?? 10000)));
  }
  async function switchView(viewName) {
    if (state.activeView === 'harness' || state.activeHarnessCleanup) { state.activeHarnessCleanup?.(); state.activeHarnessCleanup = null; }
    if (state.activeViewCleanup) { state.activeViewCleanup(); state.activeViewCleanup = null; }
    const targetView = VIEW_MOUNTERS[viewName] ? viewName : 'launchpad';
    state.activeView = targetView;
    for (const btn of railButtons) btn.classList.toggle('is-active', btn.dataset.view === targetView);
    renderSidebarQuickChats(); syncCrumbs();
    if (!els['main-view']) return;
    els['main-view'].replaceChildren();
    await VIEW_MOUNTERS[targetView](els['main-view'], ctx);
  }
  const setSelectedNodeInfo = (info) => { Object.assign(state, { selectedNodeId: info?.id || null, selectedNodeLabel: info?.label || info?.title || '', selectedNodePhase: info?.phase || 'IDLE' }); syncCrumbs(); };
  const jumpToDagNode = (nodeId) => { state.highlightedNodeId = nodeId || null; void switchView('dag'); };
  const openNodeHarness = (nodeId) => { if (state.selectedNodeId !== nodeId) Object.assign(state, { selectedNodeLabel: '', selectedNodePhase: 'EXECUTE' }); Object.assign(state, { harnessTarget: { mode: 'project', nodeId }, selectedNodeId: nodeId }); renderSidebarConversations(); return switchView('harness'); };
  const openImpromptuHarness = (conversationId) => { state.harnessTarget = { mode: 'impromptu', conversationId }; return switchView('harness'); };

  const loadHealth = () => safe(async () => {
    const health = await (await fetch('/api/health')).json();
    if (health?.workspaceDir && !state.workspaceName) applyWorkspaceContext({ workspaceDir: health.workspaceDir });
    if (state.workspaceDir) {
      const g = await invokeIpc('dag:getWorkspaceGraph', {}).catch(() => null);
      state.conversations = Array.isArray(g?.nodes) ? g.nodes.filter((n) => !String(n.id).startsWith('sub-') && n.type !== 'MemoryADRNode' && n.type !== 'DeadEndNode' && n.type !== 'CommitProvenanceNode') : [];
    } else state.conversations = [];
    renderSidebarConversations(); syncCrumbs();
  }, 'Failed to load workspace health');
  const loadWorkspaceContext = () => safe(async () => {
    const wsCtx = await invokeIpc('workspace:getContext');
    state.workspaceFolders = Array.isArray(wsCtx?.workspaceFolders) ? wsCtx.workspaceFolders : [];
    applyWorkspaceContext(wsCtx);
  }, 'Failed to load workspace context');
  const refreshQuickChats = () => safe(async () => { const r = await invokeIpc('impromptu:list', { includeArchived: false }); state.impromptuConversations = Array.isArray(r?.active) ? r.active : []; renderSidebarQuickChats(); });
  const openSettingsDrawer = () => switchView('settings');
  const createQuickChat = () => safe(async () => { const r = await invokeIpc('impromptu:create', { provider: state.activeProvider, modelId: state.activeModelId }); await refreshQuickChats(); if (r?.conversation?.id) await openImpromptuHarness(r.conversation.id); }, 'Failed to create quick chat');

  const createNewConversation = () => safe(async () => {
    if (!state.workspaceDir) { showToast('Open a project workspace first', 'error'); return; }
    const res = await invokeIpc('conversation:createNode', { title: `Conversation ${state.conversations.length + 1}`, phase: 'DESIGN', parentNodeId: null, provider: state.activeProvider, modelId: state.activeModelId });
    await loadHealth();
    if (res?.node?.id) await openNodeHarness(res.node.id);
  }, 'Failed to create conversation');

  const ctx = {
    invokeIpc, state, jumpToDagNode, refreshTopTelemetry, syncTelemetryInterval, showToast, switchView, setSelectedNodeInfo,
    applyWorkspaceContext, loadWorkspaceContext, refreshWorkspaceHealth: () => loadHealth(),
    openSettingsDrawer, openNodeHarness, openImpromptuHarness, openAutomationsModal: (nodeId) => openAutomationsDialog(ctx, nodeId ?? state.selectedNodeId, () => (state.activeView === 'dag' ? switchView('dag') : undefined)), refreshQuickChats,
  };

  mountWindowControls(); if (els['llm-switcher-mount']) mountLlmSwitcher(els['llm-switcher-mount'], ctx);
  mountSidebarBackgroundTasks({ listEl: els['sidebar-tasks-list'], clearBtn: els['clear-tasks-btn'], invokeIpc, showToast, openNodeHarness });
  for (const btn of railButtons) btn.addEventListener('click', () => void switchView(btn.dataset.view || 'launchpad'));
  for (const [id, fn] of [
    ['refresh-telemetry-btn', refreshTopTelemetry], ['workspace-switcher-btn', () => openWorkspaceSwitcherModal(ctx)], ['workspace-settings-btn', () => switchView('workspace-settings')],
    ['new-conversation-btn', createNewConversation], ['settings-btn', openSettingsDrawer],
    ['automations-rail-btn', () => ctx.openAutomationsModal()], ['new-quick-chat-btn', createQuickChat], ['cmdk-btn', () => openCommandPalette(ctx)],
    ['sidebar-collapse-btn', () => els['sidebar-collapse-btn'].setAttribute('aria-expanded', String(!els['sidebar-rail']?.classList.toggle('is-collapsed')))],
  ]) els[id]?.addEventListener('click', () => { void fn(); });
  window.addEventListener('keydown', (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey && ev.key.toLowerCase() === 'k') { ev.preventDefault(); openCommandPalette(ctx); return; }
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey && ev.key === ',') { ev.preventDefault(); void switchView('settings'); return; }
    if (!ev.ctrlKey || ev.altKey || ev.shiftKey) return;
    if (ev.key === '0') { ev.preventDefault(); void switchView('launchpad'); return; }
    const idx = Number(ev.key) - 1;
    if (idx >= 0 && idx < VIEW_ORDER.length) { ev.preventDefault(); void switchView(VIEW_ORDER[idx]); }
  });

  void Promise.all([loadHealth(), loadWorkspaceContext(), refreshQuickChats()]).then(() => {
    const startView = state.workspaceDir && state.settings?.defaultStartView === 'dag' ? 'dag' : 'launchpad';
    syncTelemetryInterval(); return Promise.all([refreshTopTelemetry(), switchView(startView)]);
  });
  return { state, switchView, refreshTopTelemetry, refreshWorkspaceHealth: () => loadHealth(), loadWorkspaceContext, refreshQuickChats };
}
if (typeof document !== 'undefined') document.addEventListener('DOMContentLoaded', () => { createAppController(); });
