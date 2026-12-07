/** @fileoverview Unified `+ New Chat ▾` split-button for Project Chats, Custom Chats, and Quick Chats. */

const mk = (tag, cls, text, props) => Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text != null ? { textContent: String(text) } : {}, props || {});

/** Builds a reusable `+ New Chat ▾` split-button that adapts cleanly to workspace vs. impromptu state. */
export function buildNewChatMenu({ ctx }) {
  const wrap = mk('div', 'new-chat-split');
  const hasWs = Boolean(ctx?.state?.workspaceDir);

  const mainBtn = mk('button', 'btn btn-sm btn-ghost new-chat-main', '+ New Chat', {
    type: 'button',
    title: hasWs ? 'Create a new project conversation' : 'Start a new Quick Chat',
  });
  mainBtn.addEventListener('click', () => {
    if (ctx?.state?.workspaceDir && typeof ctx?.createNewConversation === 'function') {
      void ctx.createNewConversation();
    } else if (typeof ctx?.createQuickChat === 'function') {
      void ctx.createQuickChat();
    } else {
      void ctx?.switchView?.('dag');
    }
  });

  const caretBtn = mk('button', 'btn btn-sm btn-ghost new-chat-caret', '▾', {
    type: 'button',
    title: 'More chat creation options',
  });
  caretBtn.setAttribute('aria-haspopup', 'menu');

  let openMenu = null;
  const closeMenu = () => {
    if (openMenu) { openMenu.remove(); openMenu = null; }
  };

  caretBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (openMenu) { closeMenu(); return; }
    const rect = wrap.getBoundingClientRect();
    const menu = mk('div', 'ctx-menu');
    menu.style.left = `${Math.max(8, Math.min(rect.left, (window.innerWidth || 1200) - 230))}px`;
    menu.style.top = `${rect.bottom + 4}px`;

    const addItem = (label, onClick, { disabled = false, accent = false } = {}) => {
      const btn = mk('button', `ctx-menu-item${accent ? ' is-accent' : ''}`, label, { type: 'button', disabled });
      btn.addEventListener('click', () => { closeMenu(); void onClick(); });
      menu.appendChild(btn);
    };

    const wsOpen = Boolean(ctx?.state?.workspaceDir);
    addItem('New Project Chat', () => ctx?.createNewConversation?.(), { disabled: !wsOpen, accent: wsOpen });
    addItem('New Project Chat (Custom…)', async () => {
      if (!wsOpen) return;
      const g = await ctx.invokeIpc('dag:getWorkspaceGraph', {}).catch(() => ({ nodes: [], groups: [] }));
      const { openCreateConversationModal } = await import('./dag-modals.js');
      openCreateConversationModal(ctx, g, async (nodeId) => {
        await ctx.refreshWorkspaceHealth?.();
        if (nodeId) await ctx.openNodeHarness?.(nodeId);
      }, false);
    }, { disabled: !wsOpen });
    menu.appendChild(mk('div', 'ctx-menu-sep'));
    addItem('New Quick Chat (Impromptu)', () => ctx?.createQuickChat?.(), { accent: !wsOpen });

    document.body.appendChild(menu);
    openMenu = menu;
    const onDocClick = (e) => {
      if (!menu.contains(e.target) && e.target !== caretBtn) {
        closeMenu();
        document.removeEventListener('click', onDocClick);
      }
    };
    setTimeout(() => document.addEventListener('click', onDocClick), 0);
  });

  wrap.append(mainBtn, caretBtn);
  return wrap;
}
