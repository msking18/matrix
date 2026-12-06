/**
 * @fileoverview Tab strip, existing-chat picker, and cross-project split-pane DOM renderer.
 */
import { buildCrossProjectPaneSelector, buildOpenChatPicker } from './chat-picker-helper.js';

const mk = (tag, cls, text, props) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
};

/** Renders the per-project chat tab bar with Open Chat picker, Worktree, and Split controls. */
export function renderChatTabStrip({ tabs, ps, wsKey, ctx, onSelectTab, onOpenExisting, onOpenInSplit, onCloseTab, onToggleSplit, onToggleWorktree }) {
  const strip = mk('div', 'chat-tabs-strip');
  const tabList = mk('div', 'chat-tabs-list');

  for (const tab of tabs) {
    const isPrim = ps.primaryKey === tab.key;
    const isSec = ps.split && ps.secondaryTab?.key === tab.key && ps.secondaryTab?.workspaceId === tab.workspaceId;
    const item = mk('div', `chat-tab${isPrim ? ' is-active' : ''}${isSec ? ' is-split-secondary' : ''}`);
    const btn = mk('button', 'chat-tab-btn', null, { type: 'button', title: tab.title });
    btn.appendChild(mk('span', 'chat-tab-title', tab.title));
    if (tab.isolatedWorkspacePath) {
      btn.appendChild(mk('span', 'chat-tab-wt mono', '🌿', { title: `Worktree: ${tab.isolatedWorkspacePath}` }));
    }
    btn.addEventListener('click', (ev) => onSelectTab(tab.key, Boolean(ev.shiftKey)));
    const closeBtn = mk('button', 'chat-tab-close', '×', { type: 'button', title: 'Close tab' });
    closeBtn.addEventListener('click', (ev) => { ev.stopPropagation(); void onCloseTab(wsKey, tab.key); });
    item.append(btn, closeBtn);
    tabList.appendChild(item);
  }

  const actions = mk('div', 'chat-tabs-actions');
  actions.appendChild(buildOpenChatPicker({ tabs, ps, wsKey, ctx, onOpenExisting, onOpenInSplit }));

  const newBtn = mk('button', 'btn btn-sm btn-ghost', '+ Chat', { type: 'button', title: 'Create a new conversation tab' });
  newBtn.addEventListener('click', () => {
    if (typeof ctx?.createNewConversation === 'function' && ctx?.state?.workspaceDir) void ctx.createNewConversation();
    else void ctx?.switchView?.('dag');
  });

  const splitBtn = mk('button', `btn btn-sm${ps.split ? ' btn-primary' : ' btn-ghost'} chat-split-toggle`, ps.split ? '◫ Split On' : '◫ Split', {
    type: 'button', title: 'Toggle 2-pane side-by-side split view (supports cross-project chats)',
  });
  splitBtn.addEventListener('click', () => { void onToggleSplit(!ps.split, wsKey); });
  actions.append(newBtn, splitBtn);

  const primTab = tabs.find((t) => t.key === ps.primaryKey) || tabs[0] || null;
  if (primTab && primTab.mode === 'project') {
    const hasWt = Boolean(primTab.isolatedWorkspacePath);
    const wtBtn = mk(
      'button',
      `btn btn-sm ${hasWt ? 'badge-openai' : 'btn-ghost'} chat-worktree-btn mono`,
      hasWt ? '🌿 Worktree' : '+ Worktree',
      { type: 'button', title: hasWt ? 'Inspect, merge, or remove chat Git worktree' : 'Isolate this chat in an opt-in Git worktree' },
    );
    wtBtn.addEventListener('click', () => {
      void Promise.resolve(onToggleWorktree(primTab.workspaceId, primTab.nodeId)).catch((err) => {
        ctx?.showToast?.(err instanceof Error ? err.message : 'Git repository required for worktree isolation', 'error');
      });
    });
    actions.appendChild(wtBtn);
  }

  strip.append(tabList, actions);
  return strip;
}

/** Mounts an isolated `mountHarness` pane with its own `paneState` and SSE cleanup handle. */
export async function mountSplitPaneHarness({ grid, tab, idx, split, ctx, mountHarness, openTab, onPickCrossProjectChat, paneCleanups }) {
  const paneEl = mk('div', 'chat-split-pane');
  if (split) {
    const pHead = mk('div', 'chat-pane-head mono');
    pHead.append(mk('span', null, `Pane ${idx + 1}:`), buildCrossProjectPaneSelector({ idx, tab, ctx, onPickCrossProjectChat }));
    paneEl.appendChild(pHead);
  }
  const bodyEl = mk('div', 'chat-pane-body');
  paneEl.appendChild(bodyEl);
  grid.appendChild(paneEl);

  if (!tab) {
    const empty = mk('div', 'chat-pane-empty');
    empty.appendChild(mk('div', 'muted mono', 'Pick any project chat above (or Shift+Click a tab) to view side-by-side.'));
    bodyEl.appendChild(empty);
    return;
  }

  const paneState = Object.create(ctx?.state || {});
  if (tab.workspaceId) paneState.workspaceId = tab.workspaceId;
  if (tab.workspaceDir) paneState.workspaceDir = tab.workspaceDir;
  if (tab.workspaceName) paneState.workspaceName = tab.workspaceName;
  paneState.harnessTarget = tab.mode === 'impromptu'
    ? { mode: 'impromptu', conversationId: tab.conversationId }
    : { mode: 'project', nodeId: tab.nodeId };
  paneState.activeHarnessCleanup = null;
  paneState.syncHarnessModel = null;

  const paneCtx = {
    ...ctx,
    state: paneState,
    invokeIpc: (ch, payload, explicitWs) => ctx.invokeIpc(ch, payload, explicitWs ?? tab.workspaceId),
    openNodeHarness: (nid) => openTab({ workspaceId: tab.workspaceId, workspaceDir: tab.workspaceDir, workspaceName: tab.workspaceName, mode: 'project', nodeId: nid }),
    openImpromptuHarness: (cid) => openTab({ workspaceId: tab.workspaceId, workspaceDir: tab.workspaceDir, workspaceName: tab.workspaceName, mode: 'impromptu', conversationId: cid }),
  };
  paneCleanups.push(() => {
    if (idx === 0 && ctx?.state) ctx.state.syncHarnessModel = null;
    paneState.activeHarnessCleanup?.();
  });
  if (typeof mountHarness === 'function') {
    await mountHarness(bodyEl, paneCtx);
    if (idx === 0 && ctx?.state) ctx.state.syncHarnessModel = (...args) => paneState.syncHarnessModel?.(...args);
  }
}
