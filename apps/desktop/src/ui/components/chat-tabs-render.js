/**
 * @fileoverview Matrix v3 per-project chat tab strip, existing-chat picker, and 2-pane split renderer.
 */
import { h } from './dom.js';
import { icon } from './icon.js';
import { mxButton } from './mx-primitives.js';
import { buildCrossProjectPaneSelector, buildOpenChatPicker } from './chat-picker-helper.js';
import { buildNewChatMenu } from './new-chat-menu.js';

/** Renders the per-project chat tab bar with Open Chat picker, Worktree, and Split controls. */
export function renderChatTabStrip({ tabs, ps, wsKey, ctx, onSelectTab, onOpenExisting, onOpenInSplit, onCloseTab, onToggleSplit, onToggleWorktree }) {
  const tabList = h('div', { className: 'chat-tabs-list' });

  for (const tab of tabs) {
    const isPrim = ps.primaryKey === tab.key;
    const isSec = ps.split && ps.secondaryTab?.key === tab.key && ps.secondaryTab?.workspaceId === tab.workspaceId;
    const cls = `chat-tab${isPrim ? ' is-active' : ''}${isSec ? ' is-split-secondary' : ''}`;
    const btn = h('button', {
      className: 'chat-tab-btn',
      type: 'button',
      title: tab.title,
      onClick: (ev) => onSelectTab(tab.key, Boolean(ev.shiftKey)),
    },
      h('span', { className: 'chat-tab-title' }, tab.title),
      tab.isolatedWorkspacePath ? h('span', { className: 'chat-tab-wt', title: `Worktree: ${tab.isolatedWorkspacePath}` }, icon('worktree', { size: 16 })) : null,
    );
    const closeBtn = h('button', {
      className: 'chat-tab-close',
      type: 'button',
      title: 'Close tab',
      'aria-label': `Close ${tab.title}`,
      onClick: (ev) => { ev.stopPropagation(); void onCloseTab(wsKey, tab.key); },
    }, icon('close', { size: 16 }));
    tabList.append(h('div', { className: cls }, btn, closeBtn));
  }

  const splitBtn = mxButton({
    label: ps.split ? 'Split on' : 'Split',
    variant: ps.split ? 'primary' : 'ghost',
    size: 'sm',
    iconName: 'split',
    title: 'Toggle 2-pane side-by-side split view',
    onClick: () => { void onToggleSplit(!ps.split, wsKey); },
  });
  splitBtn.classList.add('chat-split-toggle');

  const actions = h('div', { className: 'chat-tabs-actions' },
    buildOpenChatPicker({ tabs, ps, wsKey, ctx, onOpenExisting, onOpenInSplit }),
    buildNewChatMenu({ ctx }),
    splitBtn,
  );

  const primTab = tabs.find((t) => t.key === ps.primaryKey) || tabs[0] || null;
  if (primTab && primTab.mode === 'project') {
    const hasWt = Boolean(primTab.isolatedWorkspacePath);
    const wtBtn = mxButton({
      label: hasWt ? 'Worktree' : 'Isolate',
      variant: hasWt ? 'secondary' : 'ghost',
      size: 'sm',
      iconName: 'worktree',
      title: hasWt ? 'Inspect, merge, or remove chat Git worktree' : 'Isolate this chat in a Git worktree',
      onClick: () => {
        void Promise.resolve(onToggleWorktree(primTab.workspaceId, primTab.nodeId)).catch((err) => {
          ctx?.showToast?.(err instanceof Error ? err.message : 'Git repository required for worktree isolation', 'error');
        });
      },
    });
    wtBtn.classList.add('chat-worktree-btn');
    actions.append(wtBtn);
  }

  return h('div', { className: 'chat-tabs-strip' }, tabList, actions);
}

/** Mounts an isolated `mountHarness` pane with its own `paneState` and SSE cleanup handle. */
export async function mountSplitPaneHarness({ grid, tab, idx, split, ctx, mountHarness, openTab, onPickCrossProjectChat, paneCleanups }) {
  const paneEl = h('div', { className: 'chat-split-pane' });
  if (split) {
    paneEl.append(h('div', { className: 'chat-pane-head mx-mono' },
      h('span', null, `Pane ${idx + 1}:`),
      buildCrossProjectPaneSelector({ idx, tab, ctx, onPickCrossProjectChat }),
    ));
  }
  const bodyEl = h('div', { className: 'chat-pane-body' });
  paneEl.append(bodyEl);
  grid.append(paneEl);

  if (!tab) {
    bodyEl.append(h('div', { className: 'chat-pane-empty' },
      h('span', { className: 'mx-small' }, 'Empty split pane — select any open project chat above.'),
    ));
    return;
  }

  const paneState = { ...ctx.state, harnessTarget: { mode: tab.mode, nodeId: tab.nodeId, conversationId: tab.conversationId }, workspaceId: tab.workspaceId || ctx.state.workspaceId, activeHarnessCleanup: null };
  const paneCtx = {
    ...ctx,
    state: paneState,
    invokeIpc: (ch, pl) => ctx.invokeIpc(ch, pl, tab.workspaceId),
    openNodeHarness: (nid) => openTab({ workspaceId: tab.workspaceId, mode: 'project', nodeId: nid }),
    openImpromptuHarness: (cid) => openTab({ workspaceId: tab.workspaceId, mode: 'impromptu', conversationId: cid }),
  };
  await mountHarness(bodyEl, paneCtx);
  if (typeof paneState.activeHarnessCleanup === 'function') paneCleanups.push(paneState.activeHarnessCleanup);
}
