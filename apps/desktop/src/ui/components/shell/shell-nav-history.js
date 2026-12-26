/** @fileoverview Shell navigation history stack (Back/Forward), Chats rail badge, and Return-to-Chat header pill. */
import { h } from '../core/dom.js';
import { icon } from '../core/icon.js';
import { openMxPopover } from '../core/mx-overlays.js';
import { resolveShortcuts } from '../core/keyboard-shortcuts.js';

const MAX_HISTORY = 50;

function entrySig(e) {
  return `${e.workspaceId || ''}|${e.view || ''}|${e.vaultTab || ''}|${e.tabKey || ''}|${e.harnessTarget?.mode || ''}:${e.harnessTarget?.nodeId || e.harnessTarget?.conversationId || ''}`;
}

function parseTargetFromTabKey(tabKey) {
  if (!tabKey) return null;
  if (tabKey.startsWith('project:')) return { mode: 'project', nodeId: tabKey.slice(8) };
  if (tabKey.startsWith('quick_chat:')) return { mode: 'quick_chat', conversationId: tabKey.slice(11) };
  // DEV_COMPAT(MX-141): drop legacy impromptu: tabKey parse before v1.0.0 release
  if (tabKey.startsWith('impromptu:')) return { mode: 'quick_chat', conversationId: tabKey.slice(10) };
  return null;
}

/** Creates the navigation history controller and header/rail return-to-chat UI synchronizer. */
export function createShellNavHistory({ state, els, chatTabs, switchView, openVaultTab, openChatsView, selectChatTab, switchWorkspace }) {
  const stack = [];
  let cursor = -1;
  let isTraversing = false;
  let closeMenu = null;

  const canGoBack = () => cursor > 0;
  const canGoForward = () => cursor >= 0 && cursor < stack.length - 1;

  function syncHistoryButtons() {
    if (els['nav-back-btn']) els['nav-back-btn'].disabled = !canGoBack();
    if (els['nav-forward-btn']) els['nav-forward-btn'].disabled = !canGoForward();
  }

  function record(entry) {
    if (isTraversing || !entry?.view) { syncHistoryButtons(); return; }
    const norm = {
      view: entry.view,
      vaultTab: entry.vaultTab || null,
      workspaceId: entry.workspaceId || state.workspaceId || '',
      harnessTarget: entry.harnessTarget ? { ...entry.harnessTarget } : null,
      tabKey: entry.tabKey || null,
    };
    const sig = entrySig(norm);
    if (cursor >= 0 && entrySig(stack[cursor]) === sig) { syncHistoryButtons(); return; }
    if (cursor < stack.length - 1) stack.splice(cursor + 1);
    stack.push(norm);
    if (stack.length > MAX_HISTORY) stack.shift();
    cursor = stack.length - 1;
    syncHistoryButtons();
  }

  async function navigateToEntry(target) {
    if (!target) return;
    isTraversing = true;
    try {
      const wsExists = target.workspaceId && target.workspaceId !== state.workspaceId
        && (state.openWorkspaces || []).some((w) => w.workspaceId === target.workspaceId);
      if (wsExists && switchWorkspace) await switchWorkspace(target.workspaceId, { skipViewSwitch: true });
      if (target.view === 'vault' && openVaultTab) {
        await openVaultTab(target.vaultTab || 'mcp');
      } else if (target.view === 'harness') {
        const ht = target.harnessTarget || parseTargetFromTabKey(target.tabKey);
        if ((target.tabKey || ht) && selectChatTab) await selectChatTab(target.workspaceId || state.workspaceId, target.tabKey, ht);
        else if (openChatsView) await openChatsView();
        else await switchView?.('harness');
      } else {
        await switchView?.(target.view);
      }
    } finally {
      isTraversing = false;
      syncUi();
    }
  }

  async function goBack() {
    if (!canGoBack()) return;
    cursor -= 1;
    await navigateToEntry(stack[cursor]);
  }

  async function goForward() {
    if (!canGoForward()) return;
    cursor += 1;
    await navigateToEntry(stack[cursor]);
  }

  function renderReturnPill(openInfo) {
    const wrap = els['return-chat-wrap'];
    if (!wrap) return;
    const tabs = openInfo?.tabs || [];
    const show = state.activeView !== 'harness' && tabs.length > 0;
    wrap.hidden = !show;
    if (!show) { closeMenu?.(); closeMenu = null; wrap.replaceChildren(); return; }

    const activeTab = openInfo.activeTab || tabs[0];
    const extraCount = tabs.length - 1;
    const mainBtn = h('button', {
      className: 'mx-return-chat-main',
      type: 'button',
      title: `Return to ${activeTab.title}${extraCount > 0 ? ` (${tabs.length} open chats)` : ''}`,
      onClick: () => { closeMenu?.(); closeMenu = null; void openChatsView?.(); },
    },
      icon('chat', { size: 16 }),
      h('span', { className: 'mx-return-chat-title' }, activeTab.title || 'Chat'),
      openInfo.split ? h('span', { className: 'mx-return-chat-count' }, 'Split') : null,
      extraCount > 0 ? h('span', { className: 'mx-return-chat-count mx-mono' }, `+${extraCount}`) : null,
    );

    const pill = h('div', { className: 'mx-return-chat-pill' }, mainBtn);
    if (tabs.length > 1) {
      const chevBtn = h('button', {
        className: 'mx-return-chat-chev',
        type: 'button',
        title: 'Switch to an open chat',
        'aria-label': 'Switch to an open chat',
        'aria-haspopup': 'menu',
        onClick: (ev) => {
          ev.stopPropagation();
          if (closeMenu) { closeMenu(); closeMenu = null; return; }
          const menu = h('div', { className: 'mx-return-chat-menu', role: 'menu' },
            ...tabs.map((tab) => {
              const isPrimary = tab.key === openInfo.primaryKey;
              const isSecondary = openInfo.split && openInfo.secondaryTab?.key === tab.key && openInfo.secondaryTab?.workspaceId === tab.workspaceId;
              const tag = isSecondary ? 'Split' : isPrimary ? 'Active' : tab.mode === 'quick_chat' ? 'Quick' : '';
              return h('button', {
                className: 'mx-return-chat-item',
                type: 'button',
                role: 'menuitem',
                onClick: () => { closeMenu?.(); closeMenu = null; void selectChatTab?.(tab.workspaceId || state.workspaceId, tab.key); },
              },
                icon('chat', { size: 16 }),
                h('span', { className: 'mx-return-chat-item-title' }, tab.title || 'Chat'),
                tag ? h('span', { className: 'mx-return-chat-tag mx-mono' }, tag) : null,
              );
            }),
          );
          closeMenu = openMxPopover(chevBtn, menu, { align: 'start', onClose: () => { closeMenu = null; } });
        },
      }, icon('chevron-down', { size: 16 }));
      pill.append(chevBtn);
    }
    wrap.replaceChildren(pill);
  }

  function syncUi() {
    syncHistoryButtons();
    const openInfo = chatTabs?.getOpenTabs?.(state.workspaceId) || { tabs: [], activeTab: null, primaryKey: null, split: false, secondaryTab: null };
    const count = openInfo.tabs.length;
    const badge = els['chats-rail-badge'];
    if (badge) {
      badge.textContent = count > 9 ? '9+' : String(count);
      badge.hidden = count === 0;
    }
    const railBtn = els['chats-rail-btn'];
    if (railBtn) {
      const sc = resolveShortcuts(state.settings);
      const label = count > 0 ? `Chats (${count} open) (${sc.chats})` : `Chats (${sc.chats})`;
      railBtn.title = label;
      railBtn.setAttribute('aria-label', label);
    }
    renderReturnPill(openInfo);
  }

  const onBackClick = () => { void goBack(); };
  const onForwardClick = () => { void goForward(); };
  const onMouseUp = (ev) => {
    if (ev.button === 3) { ev.preventDefault(); void goBack(); }
    else if (ev.button === 4) { ev.preventDefault(); void goForward(); }
  };

  els['nav-back-btn']?.addEventListener('click', onBackClick);
  els['nav-forward-btn']?.addEventListener('click', onForwardClick);
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('mouseup', onMouseUp);
  }

  syncUi();

  return {
    record,
    goBack,
    goForward,
    canGoBack,
    canGoForward,
    syncUi,
    dispose: () => {
      closeMenu?.();
      closeMenu = null;
      els['nav-back-btn']?.removeEventListener('click', onBackClick);
      els['nav-forward-btn']?.removeEventListener('click', onForwardClick);
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('mouseup', onMouseUp);
      }
    },
  };
}
