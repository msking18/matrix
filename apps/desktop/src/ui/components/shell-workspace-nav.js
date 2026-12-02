/**
 * @fileoverview Per-project view memory, pooled workspace switching, and close-tab confirmation.
 */
import { mountModal } from './workspace-modals.js';

const mk = (tag, cls, text, props) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
};

/** Manages per-workspace UI view/chat memory and pooled open/switch/close flows. */
export function createWorkspaceNavController({
  state, scopedIpc, applyWorkspaceContext, loadWorkspaceContext, loadHealth,
  syncActivity, refreshTopTelemetry, switchView, openNodeHarness, openImpromptuHarness, chatTabs, showToast,
}) {
  const viewMemory = new Map();

  function saveCurrentView() {
    if (!state.workspaceId) return;
    viewMemory.set(state.workspaceId, {
      activeView: state.activeView,
      harnessTarget: state.harnessTarget ? { ...state.harnessTarget } : null,
      selectedNodeId: state.selectedNodeId,
      selectedNodeLabel: state.selectedNodeLabel,
      selectedNodePhase: state.selectedNodePhase,
    });
  }

  async function restoreOrSwitchView(wsId, opts) {
    if (opts.nodeId) { await openNodeHarness(opts.nodeId); return; }
    if (opts.view) { await switchView(opts.view); return; }
    const saved = viewMemory.get(wsId);
    if (saved) {
      Object.assign(state, {
        selectedNodeId: saved.selectedNodeId,
        selectedNodeLabel: saved.selectedNodeLabel,
        selectedNodePhase: saved.selectedNodePhase,
        harnessTarget: saved.harnessTarget,
      });
      if (saved.activeView === 'harness' && saved.harnessTarget) {
        if (saved.harnessTarget.mode === 'impromptu') await openImpromptuHarness(saved.harnessTarget.conversationId);
        else await openNodeHarness(saved.harnessTarget.nodeId);
        return;
      }
      await switchView(saved.activeView);
      return;
    }
    await switchView(state.activeView === 'harness' ? 'dag' : state.activeView);
  }

  async function switchWorkspace(dirOrId, opts = {}) {
    saveCurrentView();
    const res = await scopedIpc('workspace:openPooled', { workspaceDir: dirOrId }, null);
    state.workspaceId = res.workspaceId;
    state.finops = null;
    if (Array.isArray(res.workspaces)) state.openWorkspaces = res.workspaces;
    applyWorkspaceContext(res.context || { workspaceId: res.workspaceId, workspaceDir: res.workspaceDir, workspaceName: res.workspaceName });
    const tasks = [loadHealth(), syncActivity(), refreshTopTelemetry()];
    if (!res.context) tasks.push(loadWorkspaceContext());
    await Promise.all(tasks);
    if (!opts.skipViewSwitch) await restoreOrSwitchView(res.workspaceId, opts);
  }

  function confirmCloseActive(wsName, activeRuns) {
    return new Promise((resolve) => {
      mountModal('Close Project Tab', false, (body, close) => {
        let settled = false;
        const done = (val) => { if (!settled) { settled = true; resolve(val); } };
        body.appendChild(mk('p', 'secondary', `"${wsName}" has ${activeRuns} active run(s). Closing this project tab will stop them. Close anyway?`));
        const row = mk('div', 'modal-actions');
        const cancelBtn = mk('button', 'btn btn-ghost', 'Cancel', { type: 'button' });
        const confirmBtn = mk('button', 'btn btn-danger', 'Close Project', { type: 'button' });
        cancelBtn.addEventListener('click', () => { close(); done(false); });
        confirmBtn.addEventListener('click', () => { close(); done(true); });
        row.append(cancelBtn, confirmBtn);
        body.appendChild(row);
      });
    });
  }

  async function closeWorkspace(ws) {
    const wsId = ws?.workspaceId;
    if (!wsId) return;
    const activeRuns = Number(ws.activeTurns || 0) + Number(ws.activeSubagents || 0) + Number(ws.activeBgTasks || 0);
    if (activeRuns > 0) {
      const ok = await confirmCloseActive(ws.workspaceName || ws.workspaceDir || wsId, activeRuns);
      if (!ok) return;
    }
    const res = await scopedIpc('workspace:closePooled', { workspaceId: wsId, force: true }, null);
    if (res?.requiresConfirm) {
      const ok = await confirmCloseActive(ws.workspaceName || wsId, res.activeRuns);
      if (!ok) return;
      await scopedIpc('workspace:closePooled', { workspaceId: wsId, force: true }, null);
    }
    viewMemory.delete(wsId);
    chatTabs?.clearProject?.(wsId);
    const remaining = Array.isArray(res?.workspaces) ? res.workspaces : [];
    state.openWorkspaces = remaining;
    if (state.workspaceId !== wsId) { await syncActivity(); return; }
    if (remaining.length > 0) {
      await switchWorkspace(remaining[0].workspaceId);
      return;
    }
    Object.assign(state, {
      workspaceId: '', workspaceDir: '', workspaceName: '', vcsKind: 'none',
      conversations: [], workspaceFiles: [], workspaceFolders: [], selectedNodeId: null,
      selectedNodeLabel: '', selectedNodePhase: 'IDLE', harnessTarget: null, finops: null,
    });
    applyWorkspaceContext({ workspaceId: '', workspaceDir: '', workspaceName: '', vcsKind: 'none' });
    await Promise.all([loadHealth(), syncActivity(), refreshTopTelemetry()]);
    await switchView('launchpad');
    showToast?.('Closed last project tab');
  }

  return { switchWorkspace, closeWorkspace, saveCurrentView };
}
