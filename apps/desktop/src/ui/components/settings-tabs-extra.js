/** @fileoverview Full-View Settings tabs 4–6: Workspace & UI, Keyboard Shortcuts, and Data & Archive Manager. */
import { attachBrowseButton } from './folder-picker-modal.js';
import { openConfirmModal } from './confirm-modal.js';

const SHORTCUT_LABELS = [
  ['launchpad', 'Projects & Launchpad'], ['dag', 'Conversation Graph'], ['provenance', 'Code Provenance'],
  ['finops', 'FinOps & Hardware'], ['vault', 'Vault & MCP'], ['settings', 'Full Settings View'], ['palette', 'Command Palette'],
];

const el = (tag, cls, text, props, css) => {
  const n = Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text != null ? { textContent: String(text) } : {}, props || {});
  if (css) Object.assign(n.style, css);
  return n;
};
const field = (lbl, ctrl) => { const w = el('div'); w.append(el('label', 'field-label', lbl), ctrl); return w; };
const mkSel = (opts, val, onChange) => {
  const s = el('select', 'select');
  for (const [v, l] of opts) s.append(el('option', null, l, { value: v }));
  s.value = val; s.addEventListener('change', () => onChange(s.value));
  return s;
};

/** Renders Tab 4: Workspace Defaults, Density, Glass Intensity, Font Size, and Composer Behavior. */
export function renderAppearanceTab(host, draft, setField, ctx) {
  const uiCard = el('div', 'card view-stack', null, null, { minHeight: '0' });
  uiCard.append(el('h3', 'card-title', 'Appearance & Workspace Preferences'));
  const grid = el('div', 'form-grid');
  const fontIn = el('input', 'input mono', null, { type: 'number', min: '11', max: '18', value: String(draft.fontSizePx ?? 13) });
  fontIn.addEventListener('input', () => setField(['fontSizePx'], Number(fontIn.value)));
  grid.append(
    field('Default Start Screen', mkSel([['launchpad', 'Project Launchpad (Ctrl+0)'], ['dag', 'Active Conversation Graph (Ctrl+1)']], draft.defaultStartView || 'launchpad', (v) => setField(['defaultStartView'], v))),
    field('Interface Density', mkSel([['cozy', 'Cozy (Default)'], ['compact', 'Compact']], draft.uiDensity || 'cozy', (v) => setField(['uiDensity'], v))),
    field('Obsidian Glass Intensity', mkSel([['high', 'High Blur'], ['reduced', 'Reduced Blur'], ['solid', 'Solid Surfaces (No Blur)']], draft.glassIntensity || 'high', (v) => setField(['glassIntensity'], v))),
    field('Base UI Font Size (px)', fontIn),
    field('Chat Composer Send Key', mkSel([['ctrl-enter', 'Ctrl / Cmd + Enter'], ['enter', 'Enter (Shift+Enter for newline)']], draft.composerSendKey || 'ctrl-enter', (v) => setField(['composerSendKey'], v))),
    field('Imported Conversation Mode', mkSel([['forkable', 'Forkable / Continuable DAG'], ['read-only', 'Read-Only Reference Graph']], draft.importedGraphMode || 'forkable', (v) => setField(['importedGraphMode'], v))),
  );
  const dirIn = el('input', 'input mono', null, { type: 'text', value: draft.defaultProjectsDir || '', placeholder: 'Optional default parent folder for new projects' });
  dirIn.addEventListener('input', () => setField(['defaultProjectsDir'], dirIn.value));
  const memRow = el('label', 'toggle-row', null, null, { cursor: 'pointer' });
  const memCb = el('input', null, null, { type: 'checkbox', checked: draft.agMemoryAutoHydrate ?? true });
  memCb.addEventListener('change', () => setField(['agMemoryAutoHydrate'], memCb.checked));
  memRow.append(el('span', null, 'Auto-Hydrate .ag-memory-mcp Project Context'), memCb);
  uiCard.append(grid, field('Default New-Project Parent Directory', attachBrowseButton(ctx, dirIn, { title: 'Default Projects Folder' })), memRow);
  host.replaceChildren(uiCard);
}

/** Renders Tab 5: Keyboard Shortcuts Reference & Custom Bindings. */
export function renderShortcutsTab(host, draft, setField) {
  const card = el('div', 'card view-stack', null, null, { minHeight: '0' });
  card.append(el('h3', 'card-title', 'Global Keyboard Shortcuts'), el('div', 'muted', 'Edit shortcut chords (e.g. Ctrl+1, Ctrl+K, Ctrl+,) and click Save Changes.', null, { fontSize: '11.5px' }));
  const grid = el('div', 'form-grid');
  for (const [key, lbl] of SHORTCUT_LABELS) {
    const inp = el('input', 'input mono', null, { type: 'text', value: draft.shortcuts?.[key] || '' });
    inp.addEventListener('input', () => setField(['shortcuts', key], inp.value));
    grid.append(field(lbl, inp));
  }
  card.append(grid);
  host.replaceChildren(card);
}

/** Renders Tab 6: Unified Archive Manager (Workspaces, Impromptu, DAG Nodes) + Export/Import. */
export async function renderDataArchiveTab(host, draft, ctx, onImportJson, onReloadTab) {
  host.replaceChildren(el('div', 'muted mono', 'Loading archived items...'));
  const [regRes, impRes, dagRes] = await Promise.allSettled([
    ctx.invokeIpc('workspace:listRegistry', { includeArchived: true }),
    ctx.invokeIpc('impromptu:list', { includeArchived: true }),
    ctx.invokeIpc('conversation:listArchived'),
  ]);
  const archWs = regRes.status === 'fulfilled' ? (regRes.value?.archived || []) : [];
  const archImp = impRes.status === 'fulfilled' ? (impRes.value?.archived || []) : [];
  const archNodes = dagRes.status === 'fulfilled' ? (dagRes.value?.nodes || []) : [];

  const mkRow = (title, meta, onRestore, onDelete) => {
    const row = el('div', 'toggle-row', null, null, { flexWrap: 'wrap' });
    const left = el('div', null, null, null, { minWidth: '0' });
    left.append(el('div', null, title, null, { fontWeight: '600', color: 'var(--text-primary)' }), el('div', 'mono muted', meta, null, { fontSize: '10.5px', wordBreak: 'break-all' }));
    const btns = el('div', 'wb-chip-row');
    const rBtn = el('button', 'btn btn-sm', 'Restore', { type: 'button' });
    rBtn.addEventListener('click', async () => { rBtn.disabled = true; await onRestore(); await onReloadTab(); });
    const dBtn = el('button', 'btn btn-sm btn-danger', 'Delete', { type: 'button' });
    dBtn.addEventListener('click', () => onDelete());
    btns.append(rBtn, dBtn);
    row.append(left, btns);
    return row;
  };

  const archCard = el('div', 'card view-stack', null, null, { minHeight: '0' });
  archCard.append(el('h3', 'card-title', `Archive Manager (${archWs.length + archImp.length + archNodes.length} items)`));
  if (!archWs.length && !archImp.length && !archNodes.length) {
    archCard.append(el('div', 'empty-state', 'No archived workspaces, chats, or conversation nodes.'));
  }
  for (const w of archWs) {
    archCard.append(mkRow(`Workspace: ${w.workspaceName}`, w.workspaceDir,
      async () => { await ctx.invokeIpc('workspace:setArchived', { workspaceDir: w.workspaceDir, archived: false }); ctx.showToast?.(`Restored ${w.workspaceName}`); },
      () => openConfirmModal({ title: 'Remove Workspace', message: `Unlink "${w.workspaceName}" from Matrix? Your source files will never be deleted.`, confirmLabel: 'Remove', danger: true, checkboxLabel: 'Also delete Matrix-managed worktrees (.matrix/worktrees)', onConfirm: async ({ checked }) => { await ctx.invokeIpc('workspace:remove', { workspaceDir: w.workspaceDir, deleteWorktrees: checked }); ctx.showToast?.(`Removed ${w.workspaceName}`); await onReloadTab(); } }),
    ));
  }
  for (const c of archImp) {
    archCard.append(mkRow(`Impromptu: ${c.title}`, `${c.provider}/${c.modelId} · archived ${String(c.archivedAt || '').slice(0, 10)}`,
      async () => { await ctx.invokeIpc('impromptu:setArchived', { conversationId: c.id, archived: false }); await ctx.refreshQuickChats?.(); ctx.showToast?.(`Restored "${c.title}"`); },
      () => openConfirmModal({ title: 'Delete Impromptu Chat', message: `Permanently delete "${c.title}" and its transcript?`, confirmLabel: 'Delete Permanently', danger: true, onConfirm: async () => { await ctx.invokeIpc('impromptu:delete', { conversationId: c.id }); await ctx.refreshQuickChats?.(); ctx.showToast?.(`Deleted "${c.title}"`); await onReloadTab(); } }),
    ));
  }
  for (const n of archNodes) {
    archCard.append(mkRow(`DAG Node: ${n.title}`, `${n.activeProvider}/${n.activeModelId} · ${n.id}`,
      async () => { await ctx.invokeIpc('conversation:setArchived', { nodeId: n.id, archived: false, cascade: false }); ctx.showToast?.(`Restored node "${n.title}"`); },
      () => openConfirmModal({ title: 'Delete Conversation Node', message: `Permanently delete "${n.title}"? Direct children are reparented unless cascade is checked.`, confirmLabel: 'Delete Node', danger: true, checkboxLabel: 'Cascade delete descendant branches', onConfirm: async ({ checked }) => { await ctx.invokeIpc('conversation:deleteNode', { nodeId: n.id, cascade: checked }); ctx.showToast?.(`Deleted node "${n.title}"`); await onReloadTab(); } }),
    ));
  }

  const toolsCard = el('div', 'card view-stack', null, null, { minHeight: '0' });
  toolsCard.append(el('h3', 'card-title', 'Settings Portability & Maintenance'));
  const actRow = el('div', 'wb-chip-row');
  const expBtn = el('button', 'btn btn-sm', 'Export Settings JSON', { type: 'button' });
  expBtn.addEventListener('click', () => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(draft, null, 2)], { type: 'application/json' }));
    const a = el('a', null, null, { href: url, download: 'matrix-settings.json' }); document.body.append(a); a.click(); a.remove(); URL.revokeObjectURL(url);
  });
  const impIn = el('input', null, null, { type: 'file', accept: '.json,application/json', hidden: true });
  const impBtn = el('button', 'btn btn-sm', 'Import Settings JSON', { type: 'button' });
  impBtn.addEventListener('click', () => impIn.click());
  impIn.addEventListener('change', async () => {
    const f = impIn.files?.[0]; impIn.value = '';
    if (!f) return;
    try { await onImportJson(JSON.parse(await f.text())); } catch (e) { ctx.showToast?.(`Import failed: ${e instanceof Error ? e.message : String(e)}`, 'error'); }
  });
  const purgeBtn = el('button', 'btn btn-sm btn-danger', 'Purge Temporary Nodes', { type: 'button' });
  purgeBtn.addEventListener('click', async () => {
    const r = await ctx.invokeIpc('conversation:purgeTempNodes', {});
    ctx.showToast?.(`Purged ${r?.purgedCount ?? 0} temporary node(s)`);
  });
  actRow.append(expBtn, impBtn, impIn, purgeBtn);
  toolsCard.append(actRow);
  host.replaceChildren(archCard, toolsCard);
}
