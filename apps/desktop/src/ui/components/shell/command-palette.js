/** @fileoverview Unified Command Palette (`Ctrl+K`) with `>` actions, `@` conversations, and `#` projects. */
import { h } from '../core/dom.js';
import { icon } from '../core/icon.js';
import { openAddProjectModal } from '../modals/add-project-modal.js';
import { resolveShortcuts } from '../core/keyboard-shortcuts.js';

const NAV_ITEMS = [
  ['launchpad', 'Home', 'home'],
  ['chats', 'Chats', 'chat'],
  ['dag', 'Graph', 'graph'],
  ['swarms', 'Swarms', 'swarm'],
  ['automations', 'Automations', 'automation'],
  ['provenance', 'Provenance', 'provenance'],
  ['finops', 'Usage', 'usage'],
  ['vault', 'Tools & MCP', 'tools'],
  ['keys', 'Keys', 'keys'],
  ['settings', 'Settings', 'settings'],
];

async function collectItems(ctx) {
  const sc = resolveShortcuts(ctx?.state?.settings);
  const items = [];
  for (const [view, label, ic] of NAV_ITEMS) {
    items.push({
      group: 'Navigate', prefix: '', title: label, ic, kbd: sc[view] || '',
      run: () => void (view === 'chats' ? ctx.openChatsView?.() : view === 'keys' ? ctx.openVaultTab?.('vault') : view === 'vault' ? ctx.openVaultTab?.('mcp') : ctx.switchView?.(view)),
    });
  }
  try {
    const reg = await ctx.invokeIpc('workspace:listRegistry', { includeArchived: false });
    const list = [...(reg?.recent || reg?.workspaces || []), ...(ctx?.state?.openWorkspaces || [])];
    const seen = new Set();
    for (const w of list) {
      const key = w.workspaceDir || w.workspaceId;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const name = w.workspaceName || String(key).split(/[\\/]/).filter(Boolean).pop() || key;
      items.push({
        group: 'Projects', prefix: '#', title: name, sub: w.workspaceDir || '', ic: 'folder',
        kbd: key === ctx?.state?.workspaceDir ? 'Active' : '',
        run: () => void ctx.switchWorkspace?.(w.workspaceId || w.workspaceDir),
      });
    }
  } catch { /* non-fatal */ }

  for (const n of ctx?.state?.conversations || []) {
    items.push({
      group: 'Conversations', prefix: '@', title: n.data?.label || n.id, sub: n.data?.modelId || '', ic: 'chat',
      run: () => void ctx.openNodeHarness?.(n.id),
    });
  }
  for (const c of ctx?.state?.quickChatConversations || []) {
    items.push({
      group: 'Conversations', prefix: '@', title: c.title || c.id, sub: 'Quick chat', ic: 'chat',
      run: () => void ctx.openQuickChatHarness?.(c.id),
    });
  }

  items.push(
    { group: 'Actions', prefix: '>', title: 'New conversation', ic: 'add', run: () => void ctx.createNewConversation?.() },
    { group: 'Actions', prefix: '>', title: 'New quick chat', ic: 'chat', run: () => void ctx.createQuickChat?.() },
    { group: 'Actions', prefix: '>', title: 'Add or open project', ic: 'folder', run: () => openAddProjectModal(ctx) },
    { group: 'Actions', prefix: '>', title: 'Toggle bottom dock', ic: 'dock-toggle', kbd: sc.terminal || '', run: () => ctx.toggleDock?.() },
    { group: 'Actions', prefix: '>', title: 'Toggle conversations panel', ic: 'panel-toggle', kbd: sc.sidebar || '', run: () => ctx.toggleConvPanel?.() },
    { group: 'Actions', prefix: '>', title: 'Navigate back', ic: 'chevron-left', kbd: sc.navBack || '', run: () => void ctx.navBack?.() },
    { group: 'Actions', prefix: '>', title: 'Navigate forward', ic: 'chevron-right', kbd: sc.navForward || '', run: () => void ctx.navForward?.() },
    { group: 'Actions', prefix: '>', title: 'Refresh telemetry', ic: 'refresh', run: () => void ctx.refreshTopTelemetry?.() },
    { group: 'Actions', prefix: '>', title: 'Check for updates', ic: 'refresh', run: () => { if (ctx.state) ctx.state.settingsTab = 'updates'; void ctx.switchView?.('settings'); } },
    { group: 'Actions', prefix: '>', title: 'Report a bug', ic: 'failed', run: () => { if (ctx.state) ctx.state.settingsTab = 'updates'; void ctx.switchView?.('settings'); } },
  );
  return items;
}

/** Opens the unified Command Palette overlay (`Ctrl+K` or `#` for project switcher). */
export async function openCommandPalette(ctx, { initialPrefix = '' } = {}) {
  const modalRoot = document.getElementById('modal-root');
  if (!modalRoot) return;

  const input = h('input', {
    className: 'mx-palette-input',
    type: 'text',
    value: initialPrefix,
    placeholder: 'Search or jump to... (> actions, @ conversations, # projects)',
    'aria-label': 'Command palette search',
  });
  const listEl = h('div', { className: 'mx-palette-list', role: 'listbox' });
  const backdrop = h('div', { className: 'mx-palette-backdrop' },
    h('div', { className: 'mx-palette', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Command palette' },
      h('div', { className: 'mx-palette-input-row' }, icon('search', { size: 16 }), input),
      listEl,
      h('div', { className: 'mx-palette-foot' },
        h('span', null, '> actions · @ conversations · # projects'),
        h('span', { className: 'mx-kbd' }, 'Esc to close'),
      ),
    ),
  );

  const close = () => { modalRoot.replaceChildren(); window.removeEventListener('keydown', onKey); };
  const allItems = await collectItems(ctx);
  let filtered = [];
  let selectedIdx = 0;

  const renderList = () => {
    const raw = input.value.trim();
    const pfx = ['>', '@', '#'].includes(raw[0]) ? raw[0] : '';
    const q = (pfx ? raw.slice(1) : raw).trim().toLowerCase();
    filtered = allItems.filter((it) => {
      if (pfx && it.prefix !== pfx) return false;
      if (!q) return true;
      return `${it.title} ${it.sub || ''} ${it.group}`.toLowerCase().includes(q);
    });
    if (selectedIdx >= filtered.length) selectedIdx = Math.max(0, filtered.length - 1);
    listEl.replaceChildren();
    if (!filtered.length) {
      listEl.append(h('div', { className: 'mx-conv-empty' }, 'No matching commands, projects, or conversations.'));
      return;
    }
    let lastGroup = '';
    filtered.forEach((it, idx) => {
      if (it.group !== lastGroup) { lastGroup = it.group; listEl.append(h('div', { className: 'mx-palette-grp' }, it.group)); }
      const row = h('button', {
        className: 'mx-palette-item', type: 'button', role: 'option',
        'data-selected': String(idx === selectedIdx),
        onClick: () => { close(); it.run(); },
      },
        h('span', { className: 'mx-palette-item-left' },
          icon(it.ic, { size: 16 }),
          h('span', { className: 'mx-palette-item-title' }, it.title),
          it.sub ? h('span', { className: 'mx-mono mx-ink-3' }, it.sub) : null,
        ),
        it.kbd ? h('span', { className: 'mx-kbd' }, it.kbd) : null,
      );
      listEl.append(row);
    });
  };

  const onKey = (ev) => {
    if (ev.key === 'Escape') { ev.preventDefault(); close(); return; }
    if (ev.key === 'ArrowDown') { ev.preventDefault(); selectedIdx = Math.min(filtered.length - 1, selectedIdx + 1); renderList(); return; }
    if (ev.key === 'ArrowUp') { ev.preventDefault(); selectedIdx = Math.max(0, selectedIdx - 1); renderList(); return; }
    if (ev.key === 'Enter' && filtered[selectedIdx]) { ev.preventDefault(); const pick = filtered[selectedIdx]; close(); pick.run(); }
  };

  backdrop.addEventListener('click', (ev) => { if (ev.target === backdrop) close(); });
  input.addEventListener('input', () => { selectedIdx = 0; renderList(); });
  window.addEventListener('keydown', onKey);
  modalRoot.replaceChildren(backdrop);
  renderList();
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}
