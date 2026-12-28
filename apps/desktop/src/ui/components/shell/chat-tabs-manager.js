/**
 * @fileoverview Per-project multi-chat tab manager with cross-project 2-pane split view,
 * independent harness SSE lifecycles, and opt-in per-chat Git worktree toggle/badge.
 */
import { mountSplitPaneHarness, renderChatTabStrip } from './chat-tabs-render.js';
import { openWorktreeInspectorModal } from '../modals/worktree-badge-modal.js';

const mk = (tag, cls) => Object.assign(document.createElement(tag), cls ? { className: cls } : {});
const tabKeyOf = (spec) => (spec.mode === 'quick_chat' ? `quick_chat:${spec.conversationId}` : `project:${spec.nodeId}`);
const wsKeyOf = (wsId) => String(wsId || '').trim() || '__global__';

/**
 * Creates a per-project multi-chat tab + cross-project 2-pane split view controller.
 * Each pane mounts an independent `mountHarness` instance with isolated cleanup and SSE streams.
 */
export function createChatTabsManager(container, { ctx, mountHarness, onTabsChanged, onTabActivated }) {
  const tabsByProject = new Map();
  const stateByProject = new Map();
  const paneCache = new Map();
  const MAX_CACHED_PANES = 8;
  let renderSeq = 0;
  let activeWsKey = wsKeyOf(ctx?.state?.workspaceId);

  const ensureProjectState = (wsKey) => {
    if (!tabsByProject.has(wsKey)) tabsByProject.set(wsKey, []);
    if (!stateByProject.has(wsKey)) stateByProject.set(wsKey, { split: false, primaryKey: null, secondaryTab: null });
    return { tabs: tabsByProject.get(wsKey), ps: stateByProject.get(wsKey) };
  };

  const evictPane = (cacheKey) => {
    const entry = paneCache.get(cacheKey);
    if (!entry) return;
    paneCache.delete(cacheKey);
    try { entry.cleanup?.(); } catch { /* ignore */ }
  };

  const evictProjectPanes = (wsKey) => {
    for (const [key, entry] of [...paneCache.entries()]) {
      if (entry.wsKey === wsKey) evictPane(key);
    }
  };

  const pruneLruPanes = (activeKeys) => {
    if (paneCache.size <= MAX_CACHED_PANES) return;
    const candidates = [...paneCache.values()]
      .filter((e) => !activeKeys?.has(e.cacheKey))
      .sort((a, b) => a.lastUsed - b.lastUsed);
    while (paneCache.size > MAX_CACHED_PANES && candidates.length > 0) {
      evictPane(candidates.shift().cacheKey);
    }
  };

  const notifyDetach = () => {
    for (const entry of paneCache.values()) {
      if (entry.bodyEl?.isConnected) {
        try { entry.paneState?.onPaneDetach?.(); } catch { /* ignore */ }
      }
    }
  };

  const detach = () => {
    notifyDetach();
    if (ctx?.state) ctx.state.visibleHarnessTargets = [];
  };

  const cleanupPanes = () => {
    renderSeq += 1;
    for (const key of [...paneCache.keys()]) evictPane(key);
    if (ctx?.state) ctx.state.visibleHarnessTargets = [];
  };

  const emitTabsChanged = () => {
    try { onTabsChanged?.(); } catch { /* ignore */ }
  };

  const syncTargetFromTab = (tab) => {
    if (!tab || !ctx?.state) return;
    ctx.state.harnessTarget = tab.mode === 'quick_chat'
      ? { mode: 'quick_chat', conversationId: tab.conversationId }
      : { mode: 'project', nodeId: tab.nodeId };
    if (tab.nodeId) ctx.state.selectedNodeId = tab.nodeId;
  };

  const resolveTabMeta = (spec) => {
    const convs = Array.isArray(ctx?.state?.conversations) ? ctx.state.conversations : [];
    const imps = Array.isArray(ctx?.state?.quickChatConversations) ? ctx.state.quickChatConversations : [];
    const wsId = spec?.workspaceId ?? ctx?.state?.workspaceId ?? '';
    const wsMeta = (ctx?.state?.openWorkspaces || []).find((w) => w.workspaceId === wsId);
    const workspaceDir = spec?.workspaceDir || wsMeta?.workspaceDir || (wsId === ctx?.state?.workspaceId ? ctx?.state?.workspaceDir : '');
    const workspaceName = spec?.workspaceName || wsMeta?.workspaceName || (wsId === ctx?.state?.workspaceId ? ctx?.state?.workspaceName : '');
    if (spec.mode === 'quick_chat') {
      const c = imps.find((x) => x.id === spec.conversationId);
      return { workspaceDir, workspaceName, title: spec.title || c?.title || spec.conversationId || 'Quick Chat', isolatedWorkspacePath: null, branch: null };
    }
    const n = convs.find((x) => x.id === spec.nodeId);
    return {
      workspaceDir, workspaceName, title: spec.title || n?.data?.label || n?.id || spec.nodeId || 'Chat',
      isolatedWorkspacePath: spec.isolatedWorkspacePath ?? n?.data?.isolatedWorkspacePath ?? null,
      branch: spec.branch ?? n?.data?.vcsBranchOrChangeId ?? null,
    };
  };

  const makeTab = (spec) => ({
    key: tabKeyOf(spec),
    workspaceId: spec?.workspaceId ?? ctx?.state?.workspaceId ?? '',
    mode: spec.mode,
    nodeId: spec.nodeId,
    conversationId: spec.conversationId,
    ...resolveTabMeta(spec),
  });

  const renderTabs = async (wsKey = activeWsKey) => {
    activeWsKey = wsKey;
    const seq = ++renderSeq;
    const usedCacheKeys = new Set();
    const { tabs, ps } = ensureProjectState(wsKey);
    for (const tab of tabs) { const live = tab.mode === 'quick_chat' ? ctx?.state?.quickChatConversations?.find((c) => c.id === tab.conversationId)?.title : ctx?.state?.conversations?.find((n) => n.id === tab.nodeId)?.data?.label; if (live) tab.title = live; }
    const shell = mk('section', 'chat-tabs-shell');
    const strip = renderChatTabStrip({
      tabs, ps, wsKey, ctx,
      onSelectTab: (key, shift) => {
        const picked = tabs.find((t) => t.key === key) || null;
        if (ps.split && shift && picked) ps.secondaryTab = picked;
        else {
          ps.primaryKey = key;
          if (picked && ctx?.state) {
            ctx.state.harnessTarget = picked.mode === 'quick_chat' ? { mode: 'quick_chat', conversationId: picked.conversationId } : { mode: 'project', nodeId: picked.nodeId };
            if (picked.nodeId) ctx.state.selectedNodeId = picked.nodeId;
          }
        }
        void renderTabs(wsKey);
        emitTabsChanged();
        if (!shift && picked) onTabActivated?.(picked);
      },
      onOpenExisting: (spec) => openTab(spec),
      onOpenInSplit: (spec) => openInSplit(wsKey, spec),
      onCloseTab: closeTab,
      onToggleSplit: toggleSplit,
      onToggleWorktree: toggleWorktree,
    });
    const grid = mk('div', `chat-panes-grid${ps.split ? ' is-split' : ''}`);
    const primTab = tabs.find((t) => t.key === ps.primaryKey) || tabs[0] || null;
    const paneSpecs = ps.split ? [primTab, ps.secondaryTab || null] : [primTab];
    if (ctx?.state) {
      ctx.state.visibleHarnessTargets = paneSpecs.filter(Boolean).map((t) => ({
        mode: t.mode,
        workspaceId: t.workspaceId || ctx.state.workspaceId || '',
        nodeId: t.nodeId,
        conversationId: t.conversationId,
      }));
    }

    notifyDetach();
    shell.append(strip, grid);
    container?.replaceChildren?.(shell);

    await Promise.all(paneSpecs.map((tab, idx) => mountSplitPaneHarness({
      grid, tab, idx, split: ps.split, wsKey, ctx, mountHarness, openTab, onPickCrossProjectChat: pickCrossProjectChat, paneCache, usedCacheKeys, isStale: () => seq !== renderSeq,
    })));
    if (seq === renderSeq) pruneLruPanes(usedCacheKeys);
  };

  async function openTab(spec) {
    const wsKey = wsKeyOf(spec?.workspaceId ?? ctx?.state?.workspaceId);
    const { tabs, ps } = ensureProjectState(wsKey);
    const key = tabKeyOf(spec);
    const meta = resolveTabMeta(spec);
    let tab = tabs.find((t) => t.key === key);
    if (!tab) { tab = makeTab(spec); tabs.push(tab); } else Object.assign(tab, meta);
    if (ps.split && ps.primaryKey && ps.primaryKey !== key && !ps.secondaryTab) ps.secondaryTab = tab;
    else ps.primaryKey = key;
    await renderTabs(wsKey);
    emitTabsChanged();
    return tab;
  }

  async function openInSplit(wsKey, spec) {
    const { tabs, ps } = ensureProjectState(wsKey);
    ps.split = true;
    const tab = makeTab(spec);
    if (wsKeyOf(tab.workspaceId) === wsKey && !tabs.some((t) => t.key === tab.key)) tabs.push(tab);
    ps.secondaryTab = tab;
    await renderTabs(wsKey);
    emitTabsChanged();
  }

  async function pickCrossProjectChat(paneIdx, meta) {
    const { tabs, ps } = ensureProjectState(activeWsKey);
    const tab = makeTab(meta);
    if (paneIdx === 1) { ps.secondaryTab = tab; await renderTabs(activeWsKey); emitTabsChanged(); return; }
    if (wsKeyOf(tab.workspaceId) === activeWsKey) {
      if (!tabs.some((t) => t.key === tab.key)) tabs.push(tab);
      ps.primaryKey = tab.key;
      await renderTabs(activeWsKey);
      emitTabsChanged();
      return;
    }
    await ctx?.switchWorkspace?.(tab.workspaceId, { nodeId: tab.nodeId });
  }

  async function closeTab(wsKey, key) {
    const { tabs, ps } = ensureProjectState(wsKey);
    const idx = tabs.findIndex((t) => t.key === key);
    if (idx === -1) return;
    tabs.splice(idx, 1);
    evictPane(`${wsKey}::${key}`);
    if (ps.primaryKey === key) ps.primaryKey = tabs[0]?.key ?? null;
    if (ps.secondaryTab?.key === key && wsKeyOf(ps.secondaryTab?.workspaceId) === wsKey) {
      ps.secondaryTab = tabs.find((t) => t.key !== ps.primaryKey) ?? null;
    }
    emitTabsChanged();
    if (tabs.length === 0) { cleanupPanes(); await ctx?.switchView?.(ctx?.state?.workspaceDir ? 'dag' : 'launchpad'); return; }
    await renderTabs(wsKey);
  }

  async function toggleSplit(next, wsKey = activeWsKey) {
    const { tabs, ps } = ensureProjectState(wsKey);
    ps.split = typeof next === 'boolean' ? next : !ps.split;
    if (ps.split && (!ps.secondaryTab || (ps.secondaryTab.key === ps.primaryKey && wsKeyOf(ps.secondaryTab.workspaceId) === wsKey))) {
      const otherTab = tabs.find((t) => t.key !== ps.primaryKey);
      if (otherTab) ps.secondaryTab = otherTab;
      else {
        const conv = (ctx?.state?.conversations || []).find((c) => `project:${c.id}` !== ps.primaryKey);
        if (conv) {
          const created = makeTab({ workspaceId: wsKey === '__global__' ? '' : wsKey, mode: 'project', nodeId: conv.id });
          tabs.push(created);
          ps.secondaryTab = created;
        }
      }
    }
    await renderTabs(wsKey);
    emitTabsChanged();
  }

  async function toggleWorktree(workspaceId, nodeId) {
    const wsKey = wsKeyOf(workspaceId ?? activeWsKey);
    const { tabs } = ensureProjectState(wsKey);
    const tab = tabs.find((t) => t.nodeId === nodeId);
    try {
      if (tab?.isolatedWorkspacePath) {
        await openWorktreeInspectorModal({
          ctx, workspaceId: tab.workspaceId, nodeId, branch: tab.branch, worktreePath: tab.isolatedWorkspacePath,
          onChanged: async ({ removed }) => {
            if (removed) { tab.isolatedWorkspacePath = null; tab.branch = null; }
            await ctx?.refreshWorkspaceHealth?.();
            evictPane(`${wsKey}::project:${nodeId}`);
            await renderTabs(wsKey);
          },
        });
        return null;
      }
      const info = await ctx.invokeIpc('worktree:create', { nodeId }, workspaceId);
      if (tab && info) { tab.isolatedWorkspacePath = info.worktreePath; tab.branch = info.branch; }
      ctx?.showToast?.(`Isolated chat in worktree ${info?.branch || nodeId}`);
      await ctx?.refreshWorkspaceHealth?.();
      evictPane(`${wsKey}::project:${nodeId}`);
      await renderTabs(wsKey);
      return info;
    } catch (err) {
      ctx?.showToast?.(err instanceof Error ? err.message : 'Git repository required for worktree isolation', 'error');
      return null;
    }
  }

  const getOpenTabs = (wsId = activeWsKey) => {
    const { tabs, ps } = ensureProjectState(wsKeyOf(wsId));
    const activeTab = tabs.find((t) => t.key === ps.primaryKey) || tabs[0] || null;
    return { tabs: [...tabs], primaryKey: ps.primaryKey, split: ps.split, secondaryTab: ps.secondaryTab, activeTab };
  };

  async function restoreActiveTabs(wsId) {
    const wsKey = wsKeyOf(wsId ?? ctx?.state?.workspaceId);
    const { tabs, ps } = ensureProjectState(wsKey);
    if (tabs.length === 0) return false;
    syncTargetFromTab(tabs.find((t) => t.key === ps.primaryKey) || tabs[0]);
    await renderTabs(wsKey);
    return true;
  }

  async function selectTabByKey(wsId, key) {
    const wsKey = wsKeyOf(wsId ?? ctx?.state?.workspaceId);
    const { tabs, ps } = ensureProjectState(wsKey);
    const picked = tabs.find((t) => t.key === key);
    if (!picked) return false;
    ps.primaryKey = key;
    syncTargetFromTab(picked);
    await renderTabs(wsKey);
    emitTabsChanged();
    return true;
  }

  return {
    openTab, closeTab, toggleSplit, toggleWorktree, detach, getOpenTabs, restoreActiveTabs, selectTabByKey,
    clearProject: (wsId) => { const k = wsKeyOf(wsId); evictProjectPanes(k); tabsByProject.delete(k); stateByProject.delete(k); emitTabsChanged(); },
    render: (wsId) => renderTabs(wsKeyOf(wsId ?? activeWsKey)),
    dispose: cleanupPanes,
  };
}
