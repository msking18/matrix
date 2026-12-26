/**
 * @fileoverview Existing-chat picker dropdown and cross-project Split Pane selector.
 */

const mk = (tag, cls, text, props) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
};

/** Attaches an `Open Chat ▾` picker popover listing project conversations & quick chats. */
export function buildOpenChatPicker({ tabs, ps, wsKey, ctx, onOpenExisting, onOpenInSplit }) {
  const wrap = mk('div', 'chat-picker-wrap');
  const trigger = mk('button', 'btn btn-sm btn-ghost', 'Open Chat ▾', {
    type: 'button', title: 'Open an existing conversation or quick chat in a tab',
  });
  let menuEl = null;

  const closeMenu = () => {
    menuEl?.remove();
    menuEl = null;
    document.removeEventListener('mousedown', onDocDown, true);
  };
  const onDocDown = (ev) => { if (wrap && !wrap.contains(ev.target)) closeMenu(); };

  trigger.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (menuEl) { closeMenu(); return; }
    menuEl = mk('div', 'chat-picker-menu');
    const openKeys = new Set(tabs.map((t) => t.key));
    const items = [
      ...(ctx?.state?.conversations || []).map((c) => ({
        key: `project:${c.id}`, mode: 'project', nodeId: c.id,
        title: c.data?.label || c.id, badge: c.data?.phase || 'CHAT',
      })),
      ...(ctx?.state?.quickChatConversations || []).map((c) => ({
        key: `quick_chat:${c.id}`, mode: 'quick_chat', conversationId: c.id,
        title: c.title || c.id, badge: 'QUICK',
      })),
    ];

    if (items.length === 0) {
      menuEl.appendChild(mk('div', 'chat-picker-empty muted mono', 'No existing chats in this project'));
    }
    for (const item of items) {
      const row = mk('div', 'chat-picker-row');
      const btn = mk('button', `chat-picker-item${openKeys.has(item.key) ? ' is-open' : ''}`, null, { type: 'button' });
      btn.append(
        mk('span', 'chat-picker-dot', openKeys.has(item.key) ? '●' : '○'),
        mk('span', 'chat-picker-title', item.title),
        mk('span', 'badge mono', item.badge),
      );
      btn.addEventListener('click', () => {
        closeMenu();
        void onOpenExisting({ ...item, workspaceId: wsKey === '__global__' ? '' : wsKey });
      });
      const splitBtn = mk('button', 'chat-picker-split-btn', '◫', {
        type: 'button', title: 'Open side-by-side in Split Pane 2',
      });
      splitBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeMenu();
        void onOpenInSplit({ ...item, workspaceId: wsKey === '__global__' ? '' : wsKey });
      });
      row.append(btn, splitBtn);
      menuEl.appendChild(row);
    }
    wrap.appendChild(menuEl);
    document.addEventListener('mousedown', onDocDown, true);
  });

  wrap.appendChild(trigger);
  return wrap;
}

/** Builds a cross-project conversation selector inside a Split Pane header (`Pane 1` / `Pane 2`). */
export function buildCrossProjectPaneSelector({ idx, tab, ctx, onPickCrossProjectChat }) {
  const select = mk('select', 'chat-pane-select mono', null, {
    title: 'Choose any open project conversation for this pane',
  });
  const curVal = tab ? `${tab.workspaceId || ''}::${tab.mode}::${tab.conversationId || tab.nodeId}` : '';
  select.appendChild(mk('option', null, tab ? `${tab.workspaceName || 'Project'} · ${tab.title}` : 'Select project chat…', { value: curVal }));

  const workspaces = Array.isArray(ctx?.state?.openWorkspaces) && ctx.state.openWorkspaces.length
    ? ctx.state.openWorkspaces
    : (ctx?.state?.workspaceDir ? [{ workspaceId: ctx.state.workspaceId, workspaceName: ctx.state.workspaceName, workspaceDir: ctx.state.workspaceDir }] : []);

  let loaded = false;
  const populate = async () => {
    if (loaded) return;
    loaded = true;
    const opts = [];
    for (const w of workspaces) {
      try {
        const g = await ctx.invokeIpc('dag:getWorkspaceGraph', {}, w.workspaceId || undefined);
        const nodes = Array.isArray(g?.nodes) ? g.nodes.filter((n) => !String(n.id).startsWith('sub-') && n.type !== 'MemoryADRNode' && n.type !== 'DeadEndNode' && n.type !== 'CommitProvenanceNode') : [];
        for (const n of nodes) {
          const val = `${w.workspaceId || ''}::project::${n.id}`;
          opts.push({ val, label: `${w.workspaceName || w.workspaceDir} · ${n.data?.label || n.id}`, meta: { workspaceId: w.workspaceId, workspaceDir: w.workspaceDir, workspaceName: w.workspaceName, mode: 'project', nodeId: n.id, title: n.data?.label || n.id } });
        }
      } catch { /* ignore unavailable workspace */ }
    }
    select.replaceChildren(mk('option', null, 'Select project chat…', { value: '' }));
    for (const o of opts) {
      const optEl = mk('option', null, o.label, { value: o.val });
      optEl.dataset.meta = JSON.stringify(o.meta);
      select.appendChild(optEl);
    }
    if (curVal && opts.some((o) => o.val === curVal)) select.value = curVal;
  };

  select.addEventListener('pointerdown', () => { void populate(); });
  select.addEventListener('focus', () => { void populate(); });
  select.addEventListener('change', () => {
    const sel = select.selectedOptions?.[0];
    if (!sel?.dataset?.meta) return;
    try { void onPickCrossProjectChat(idx, JSON.parse(sel.dataset.meta)); } catch { /* ignore */ }
  });
  return select;
}
