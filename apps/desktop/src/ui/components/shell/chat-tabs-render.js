/**
 * @fileoverview Matrix v3 per-project chat tab strip, existing-chat picker, and 2-pane split renderer.
 */
import { h } from '../core/dom.js';
import { icon } from '../core/icon.js';
import { mxButton } from '../core/mx-primitives.js';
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

/** Syncs the active primary pane's model, context, and orchestration hooks back onto shared `ctx.state`. */
function syncActivePaneToCtx(ctx, paneState) {
  if (!ctx?.state || !paneState) return;
  ctx.state.syncHarnessModel = paneState.syncHarnessModel || null;
  ctx.state.syncHarnessContext = paneState.syncHarnessContext || null;
  ctx.state.persistChatOrchestration = paneState.persistChatOrchestration || null;
  ctx.state.orchestration = paneState.orchestration ?? ctx.state.settings?.orchestration ?? null;
  paneState.onPaneActivate?.();
}

/** Mounts (or reuses from LRU cache) an isolated `mountHarness` pane with its own `paneState` and SSE cleanup handle. */
export async function mountSplitPaneHarness({ grid, tab, idx, split, wsKey, ctx, mountHarness, openTab, onPickCrossProjectChat, paneCache, usedCacheKeys, isStale }) {
  const paneEl = h('div', { className: 'chat-split-pane' });
  if (split) {
    paneEl.append(h('div', { className: 'chat-pane-head mx-mono' },
      h('span', null, `Pane ${idx + 1}:`),
      buildCrossProjectPaneSelector({ idx, tab, ctx, onPickCrossProjectChat }),
    ));
  }
  grid.append(paneEl);

  if (!tab) {
    const emptyBody = h('div', { className: 'chat-pane-body' },
      h('div', { className: 'chat-pane-empty' },
        h('span', { className: 'mx-small' }, 'Empty split pane — select any open project chat above.'),
      ),
    );
    paneEl.append(emptyBody);
    return;
  }

  const normalizedWs = wsKey || '__global__';
  const cacheKey = `${normalizedWs}::${tab.key}`;
  if (paneCache?.has(cacheKey) && !usedCacheKeys?.has(cacheKey)) {
    const entry = paneCache.get(cacheKey);
    entry.lastUsed = Date.now();
    usedCacheKeys?.add(cacheKey);
    paneEl.append(entry.bodyEl);
    entry.paneState?.onPaneAttach?.();
    if (idx === 0) syncActivePaneToCtx(ctx, entry.paneState);
    return;
  }

  const bodyEl = h('div', { className: 'chat-pane-body' },
    h('div', { className: 'chat-pane-empty' },
      h('span', { className: 'mx-small' }, 'Loading chat...'),
    ),
  );
  paneEl.append(bodyEl);

  const paneState = { ...ctx.state, harnessTarget: { mode: tab.mode, nodeId: tab.nodeId, conversationId: tab.conversationId }, workspaceId: tab.workspaceId || ctx.state.workspaceId, activeHarnessCleanup: null, onPaneActivate: null };
  const paneCtx = {
    ...ctx,
    state: paneState,
    invokeIpc: (ch, pl) => ctx.invokeIpc(ch, pl, tab.workspaceId),
    openNodeHarness: (nid, title) => openTab({ workspaceId: tab.workspaceId, mode: 'project', nodeId: nid, ...(title ? { title } : {}) }),
    openQuickChatHarness: (cid, title) => openTab({ workspaceId: tab.workspaceId, mode: 'quick_chat', conversationId: cid, ...(title ? { title } : {}) }),
  };
  await mountHarness(bodyEl, paneCtx);
  if (isStale?.()) {
    try { paneState.activeHarnessCleanup?.(); } catch { /* ignore */ }
    return;
  }
  const cleanup = typeof paneState.activeHarnessCleanup === 'function' ? paneState.activeHarnessCleanup : null;
  if (paneCache && !usedCacheKeys?.has(cacheKey)) {
    paneCache.set(cacheKey, { cacheKey, wsKey: normalizedWs, tabKey: tab.key, bodyEl, paneState, cleanup, lastUsed: Date.now() });
    usedCacheKeys?.add(cacheKey);
  }
  if (idx === 0) syncActivePaneToCtx(ctx, paneState);
}
