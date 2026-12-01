/**
 * @fileoverview Per-project multi-chat tab manager with 2-pane side-by-side split view,
 * independent harness SSE lifecycles, and opt-in per-chat Git worktree toggle/badge.
 */
import { mountSplitPaneHarness, renderChatTabStrip } from './chat-tabs-render.js';
import { openWorktreeInspectorModal } from './worktree-badge-modal.js';

const mk = (tag, cls) => Object.assign(document.createElement(tag), cls ? { className: cls } : {});
const tabKeyOf = (spec) => (spec.mode === 'impromptu' ? `impromptu:${spec.conversationId}` : `project:${spec.nodeId}`);
const wsKeyOf = (wsId) => String(wsId || '').trim() || '__global__';

/**
 * Creates a per-project multi-chat tab + optional 2-pane split view controller.
 * Each pane mounts an independent `mountHarness` instance with isolated cleanup and SSE streams.
 */
export function createChatTabsManager(container, { ctx, mountHarness }) {
  const tabsByProject = new Map();
  const stateByProject = new Map();
  let paneCleanups = [];
  let activeWsKey = wsKeyOf(ctx?.state?.workspaceId);

  const ensureProjectState = (wsKey) => {
    if (!tabsByProject.has(wsKey)) tabsByProject.set(wsKey, []);
    if (!stateByProject.has(wsKey)) stateByProject.set(wsKey, { split: false, primaryKey: null, secondaryKey: null });
    return { tabs: tabsByProject.get(wsKey), ps: stateByProject.get(wsKey) };
  };

  const cleanupPanes = () => {
    for (const fn of paneCleanups) { try { fn?.(); } catch { /* ignore */ } }
    paneCleanups = [];
  };

  const resolveTabMeta = (spec) => {
    const convs = Array.isArray(ctx?.state?.conversations) ? ctx.state.conversations : [];
    const imps = Array.isArray(ctx?.state?.impromptuConversations) ? ctx.state.impromptuConversations : [];
    if (spec.mode === 'impromptu') {
      const c = imps.find((x) => x.id === spec.conversationId);
      return { title: spec.title || c?.title || spec.conversationId || 'Quick Chat', isolatedWorkspacePath: null, branch: null };
    }
    const n = convs.find((x) => x.id === spec.nodeId);
    return {
      title: spec.title || n?.data?.label || n?.id || spec.nodeId || 'Chat',
      isolatedWorkspacePath: spec.isolatedWorkspacePath ?? n?.data?.isolatedWorkspacePath ?? null,
      branch: spec.branch ?? n?.data?.vcsBranchOrChangeId ?? null,
    };
  };

  const renderTabs = async (wsKey = activeWsKey) => {
    activeWsKey = wsKey;
    cleanupPanes();
    const { tabs, ps } = ensureProjectState(wsKey);
    const shell = mk('section', 'chat-tabs-shell');
    const strip = renderChatTabStrip({
      tabs, ps, wsKey, ctx,
      onSelectTab: (key, shift) => {
        if (ps.split && shift) ps.secondaryKey = key;
        else ps.primaryKey = key;
        void renderTabs(wsKey);
      },
      onCloseTab: closeTab,
      onToggleSplit: toggleSplit,
      onToggleWorktree: toggleWorktree,
    });
    const grid = mk('div', `chat-panes-grid${ps.split ? ' is-split' : ''}`);
    const primTab = tabs.find((t) => t.key === ps.primaryKey) || tabs[0] || null;
    const paneSpecs = ps.split ? [primTab, tabs.find((t) => t.key === ps.secondaryKey) || null] : [primTab];

    for (let idx = 0; idx < paneSpecs.length; idx += 1) {
      await mountSplitPaneHarness({
        grid, tab: paneSpecs[idx], idx, split: ps.split, ctx, mountHarness, openTab, paneCleanups,
      });
    }
    shell.append(strip, grid);
    container?.replaceChildren?.(shell);
  };

  async function openTab(spec) {
    const wsKey = wsKeyOf(spec?.workspaceId ?? ctx?.state?.workspaceId);
    const { tabs, ps } = ensureProjectState(wsKey);
    const key = tabKeyOf(spec);
    const meta = resolveTabMeta(spec);
    let tab = tabs.find((t) => t.key === key);
    if (!tab) {
      tab = { key, workspaceId: spec?.workspaceId ?? ctx?.state?.workspaceId ?? '', mode: spec.mode, nodeId: spec.nodeId, conversationId: spec.conversationId, ...meta };
      tabs.push(tab);
    } else {
      Object.assign(tab, meta);
    }
    if (ps.split && ps.primaryKey && ps.primaryKey !== key && !ps.secondaryKey) ps.secondaryKey = key;
    else ps.primaryKey = key;
    await renderTabs(wsKey);
    return tab;
  }

  async function closeTab(wsKey, key) {
    const { tabs, ps } = ensureProjectState(wsKey);
    const idx = tabs.findIndex((t) => t.key === key);
    if (idx === -1) return;
    tabs.splice(idx, 1);
    if (ps.primaryKey === key) ps.primaryKey = tabs[0]?.key ?? null;
    if (ps.secondaryKey === key) ps.secondaryKey = tabs.find((t) => t.key !== ps.primaryKey)?.key ?? null;
    if (tabs.length === 0) { cleanupPanes(); await ctx?.switchView?.('dag'); return; }
    await renderTabs(wsKey);
  }

  async function toggleSplit(next, wsKey = activeWsKey) {
    const { tabs, ps } = ensureProjectState(wsKey);
    ps.split = typeof next === 'boolean' ? next : !ps.split;
    if (ps.split && (!ps.secondaryKey || ps.secondaryKey === ps.primaryKey)) {
      const otherTab = tabs.find((t) => t.key !== ps.primaryKey);
      if (otherTab) {
        ps.secondaryKey = otherTab.key;
      } else {
        const conv = (ctx?.state?.conversations || []).find((c) => `project:${c.id}` !== ps.primaryKey);
        if (conv) {
          const created = { key: `project:${conv.id}`, workspaceId: wsKey === '__global__' ? '' : wsKey, mode: 'project', nodeId: conv.id, ...resolveTabMeta({ mode: 'project', nodeId: conv.id }) };
          tabs.push(created);
          ps.secondaryKey = created.key;
        }
      }
    }
    await renderTabs(wsKey);
  }

  async function toggleWorktree(workspaceId, nodeId) {
    const wsKey = wsKeyOf(workspaceId ?? activeWsKey);
    const { tabs } = ensureProjectState(wsKey);
    const tab = tabs.find((t) => t.nodeId === nodeId);
    if (tab?.isolatedWorkspacePath) {
      await openWorktreeInspectorModal({
        ctx, workspaceId: tab.workspaceId, nodeId, branch: tab.branch, worktreePath: tab.isolatedWorkspacePath,
        onChanged: async ({ removed }) => {
          if (removed) { tab.isolatedWorkspacePath = null; tab.branch = null; }
          await ctx?.refreshWorkspaceHealth?.();
          await renderTabs(wsKey);
        },
      });
      return null;
    }
    const info = await ctx.invokeIpc('worktree:create', { nodeId }, workspaceId);
    if (tab && info) { tab.isolatedWorkspacePath = info.worktreePath; tab.branch = info.branch; }
    ctx?.showToast?.(`Isolated chat in worktree ${info?.branch || nodeId}`);
    await ctx?.refreshWorkspaceHealth?.();
    await renderTabs(wsKey);
    return info;
  }

  return {
    openTab, closeTab, toggleSplit, toggleWorktree,
    render: (wsId) => renderTabs(wsKeyOf(wsId ?? activeWsKey)),
    dispose: cleanupPanes,
  };
}
