/** @fileoverview Full-catalog Vault model visibility, multi-select, filter, and thinking level controls. */
import { createModelSelectionController } from './vault-model-selection.js';
import { createModelContextMenu } from './vault-model-context-menu.js';

const THINKING_OPTS = [['auto', 'Auto'], ['off', 'Off'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High']];
const CHIPS = [['all', 'All'], ['enabled', 'Enabled'], ['free', 'Free'], ['thinking', 'Thinking']];

const el = (tag, cls, text, props, css) => {
  const n = Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text != null ? { textContent: String(text) } : {}, props || {});
  if (css) Object.assign(n.style, css);
  return n;
};
const mkBtn = (label, cls, onClick) => {
  const b = el('button', `btn btn-sm ${cls || ''}`.trim(), label, { type: 'button' });
  b.addEventListener('click', (ev) => { void onClick(b, ev); });
  return b;
};

function buildThinkingSelect(m, ctx, onError) {
  const sel = el('select', 'select mono', null, { disabled: !m.supportsThinking }, { width: '104px', padding: '4px 6px', fontSize: '11px' });
  for (const [v, lbl] of m.supportsThinking ? THINKING_OPTS : [['off', '—']]) sel.append(el('option', null, lbl, { value: v }));
  sel.value = m.supportsThinking ? (m.defaultThinkingLevel || 'auto') : 'off';
  sel.addEventListener('change', async () => {
    const prev = m.defaultThinkingLevel || 'auto';
    sel.disabled = true;
    try {
      await ctx.invokeIpc('vault:setModelPreferences', { modelRecordId: m.id, provider: m.provider, modelId: m.modelId, defaultThinkingLevel: sel.value });
      m.defaultThinkingLevel = sel.value;
      await ctx?.refreshModels?.();
    } catch (err) { sel.value = prev; onError(err); } finally { if (sel.isConnected) sel.disabled = !m.supportsThinking; }
  });
  return sel;
}

function buildCapBadges(m) {
  const row = el('div', 'wb-chip-row');
  for (const [flag, cls, lbl] of [[m.supportsTools, 'badge-gemini', 'tools'], [m.supportsThinking, 'badge-openrouter', 'thinking'], [m.supportsCaching, 'badge-openai', 'caching'], [m.isLoadedInVram, 'badge-local', 'VRAM']]) if (flag) row.append(el('span', `badge ${cls} mono`, lbl));
  if (!row.children.length) row.append(el('span', 'muted mono', 'standard'));
  return row;
}

/** Renders the per-key model catalog with master toggle, filters, Shift+A, and context menu. */
export function renderVaultModelCatalog(container, ctx, state) {
  const models = Array.isArray(state?.models) ? state.models : [];
  const sel = createModelSelectionController(models), ctxMenu = createModelContextMenu();
  let query = '', chip = 'all', rowRefs = [], filteredIds = [];

  const card = el('div', 'card card-glow', null, { tabIndex: -1 }), head = el('div', 'card-header');
  const headLeft = el('div', 'topbar-left', null, null, { gap: '8px', flexWrap: 'wrap' });
  const titleEl = el('h3', 'card-title');
  const srcBadge = state?.source ? el('span', `badge ${state.source === 'live' ? 'badge-openai' : 'badge-gold'} mono`, `source: ${state.source}`) : null;
  headLeft.append(titleEl, ...(srcBadge ? [srcBadge] : []));
  const cleanup = () => { ctxMenu.close(); document.removeEventListener?.('keydown', onKeyDown); };
  head.append(headLeft, mkBtn('Close', 'btn-ghost', () => { cleanup(); state?.onClose ? state.onClose() : container.replaceChildren(); }));

  const controls = el('div', null, null, null, { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center', marginBottom: '8px' });
  const search = el('input', 'input mono', null, { type: 'text', placeholder: 'Filter by model ID or name...' }, { flex: '1 1 220px', minWidth: '180px' });
  const chipBar = el('div', 'subtab-bar'), chipBtns = new Map(), bulkBar = el('div', 'wb-chip-row');
  const actionRow = el('div', null, null, null, { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' });
  const selBar = el('div', 'wb-chip-row', null, null, { display: 'none', alignItems: 'center' });
  const selBadge = el('span', 'badge badge-gold mono', '0 selected');
  const persistBar = el('div', 'wb-chip-row', null, null, { marginLeft: 'auto' });
  const hint = el('div', 'muted mono', 'Header checkbox toggles all filtered · Ctrl/Cmd+Click or Shift+Click to multi-select · Shift+A selects all filtered · Right-click for Enable/Hide menu', null, { fontSize: '11px', marginBottom: '8px' });

  const scrollWrap = el('div', null, null, null, { maxHeight: '360px', overflowY: 'auto', border: '1px solid var(--border-hairline)', borderRadius: '8px' });
  const tbl = el('table', 'data-table'), thead = el('thead'), hr = el('tr'), tbody = el('tbody');
  const masterCb = el('input', null, null, { type: 'checkbox', title: 'Check or uncheck all filtered models' });
  masterCb.setAttribute?.('aria-label', 'Toggle all visible models');
  const showTh = el('th'), masterLbl = el('label', 'catalog-master-th');
  masterLbl.append(masterCb, el('span', null, 'Show')); showTh.append(masterLbl); hr.append(showTh);
  for (const h of ['Model', 'Context', 'Capabilities', 'Default Thinking']) hr.append(el('th', null, h));
  thead.append(hr); tbl.append(thead, tbody); scrollWrap.append(tbl);
  scrollWrap.addEventListener('scroll', () => ctxMenu.close());

  const onErr = (err) => ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
  const getFiltered = () => {
    const q = query.trim().toLowerCase();
    return models.filter((m) => {
      if (chip === 'enabled' && !sel.isVisible(m.id)) return false;
      if (chip === 'free' && !m.isFree) return false;
      if (chip === 'thinking' && !m.supportsThinking) return false;
      return !q || `${m.modelId || ''} ${m.displayName || ''}`.toLowerCase().includes(q);
    });
  };

  let resetBtn, applyBtn;
  const syncBars = () => {
    titleEl.textContent = `${String(state?.provider || '').toUpperCase()} Models · Showing ${sel.getVisibleCount()} of ${models.length} in switcher`;
    const nSel = sel.getSelectedCount(), dirty = sel.getDirtyCount(), cs = sel.getFilteredCheckState(filteredIds);
    masterCb.disabled = cs.total === 0; masterCb.checked = cs.checked; masterCb.indeterminate = cs.indeterminate;
    selBar.style.display = nSel > 0 ? 'flex' : 'none';
    selBadge.textContent = `${nSel} selected`;
    resetBtn.hidden = dirty === 0; resetBtn.disabled = dirty === 0;
    applyBtn.disabled = dirty === 0;
    applyBtn.textContent = dirty > 0 ? `Apply Changes (${dirty})` : 'Apply Changes';
  };
  const syncRowStates = () => { for (const { id, tr, cb } of rowRefs) { cb.checked = sel.isVisible(id); tr.classList.toggle('is-selected', sel.isSelected(id)); } syncBars(); };
  const applyVis = (fn) => { fn(); if (chip === 'enabled') paintRows(); else syncRowStates(); };
  const runApply = async () => {
    applyBtn.disabled = true;
    try {
      await ctx.invokeIpc('vault:bulkSetModelVisibility', { apiKeyId: state.apiKeyId, ...sel.buildBulkPayload() });
      sel.commitSaved(); await ctx?.refreshModels?.();
      ctx?.showToast?.(`Saved ${sel.getVisibleCount()} visible model(s)`);
      if (chip === 'enabled') paintRows(); else syncRowStates();
    } catch (err) { onErr(err); syncBars(); }
  };
  const openRowMenu = (ev, id) => {
    ev.preventDefault?.(); sel.ensureRowSelectedForContext(id); syncRowStates();
    ctxMenu.open({
      x: ev.clientX, y: ev.clientY, selectedCount: sel.getSelectedCount(), dirtyCount: sel.getDirtyCount(), host: document.body || card,
      actions: {
        onEnable: () => applyVis(() => sel.setSelectedVisibility(true)),
        onDisable: () => applyVis(() => sel.setSelectedVisibility(false)),
        onSelectAll: () => { sel.selectAllFilteredRows(filteredIds); syncRowStates(); },
        onClear: () => { sel.clearSelection(); syncRowStates(); },
        onApply: () => { void runApply(); },
      },
    });
  };
  const isTextTarget = (t) => (t?.tagName === 'INPUT' && t.type !== 'checkbox') || t?.tagName === 'TEXTAREA' || t?.tagName === 'SELECT' || Boolean(t?.isContentEditable);
  const onKeyDown = (ev) => {
    if (card.isConnected === false) { cleanup(); return; }
    if (isTextTarget(ev.target)) return;
    if (ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.altKey && String(ev.key || '').toLowerCase() === 'a') {
      ev.preventDefault?.(); sel.selectAllFilteredRows(filteredIds); syncRowStates();
    } else if (ev.key === 'Escape' && !ctxMenu.isOpen() && sel.getSelectedCount() > 0) {
      sel.clearSelection(); syncRowStates();
    }
  };
  masterCb.addEventListener('click', () => { const cs = sel.getFilteredCheckState(filteredIds); applyVis(() => sel.setFilteredVisibility(filteredIds, !cs.checked)); });

  const paintRows = () => {
    for (const [id, b] of chipBtns) b.classList.toggle('is-active', id === chip);
    const filtered = getFiltered();
    filteredIds = filtered.map((m) => m.id);
    if (!filtered.length) {
      rowRefs = []; const tr = el('tr');
      tr.append(el('td', 'empty-state', models.length ? 'No models match the current filter.' : 'No models discovered for this API key.', { colSpan: 5 }));
      tbody.replaceChildren(tr); syncBars(); return;
    }
    rowRefs = [];
    const rows = filtered.map((m) => {
      const tr = el('tr', `is-selectable${sel.isSelected(m.id) ? ' is-selected' : ''}`);
      const cb = el('input', null, null, { type: 'checkbox', checked: sel.isVisible(m.id) });
      cb.addEventListener('click', (ev) => {
        if (ev.ctrlKey || ev.metaKey) { ev.preventDefault(); sel.selectRow(m.id, filteredIds, { ctrlKey: true }); syncRowStates(); return; }
        sel.toggleVisibility(m.id, filteredIds, { shiftKey: ev.shiftKey });
        if (chip === 'enabled') paintRows(); else syncRowStates();
      });
      tr.addEventListener('click', (ev) => {
        if (ev.target?.closest?.('input, select, button')) return;
        sel.selectRow(m.id, filteredIds, { ctrlKey: ev.ctrlKey, metaKey: ev.metaKey, shiftKey: ev.shiftKey }); syncRowStates();
      });
      tr.addEventListener('contextmenu', (ev) => openRowMenu(ev, m.id));
      const showTd = el('td'); showTd.append(cb);
      const nameTd = el('td'), nameTop = el('div', null, null, null, { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' });
      nameTop.append(el('span', null, m.displayName || m.modelId, null, { fontWeight: '600' }));
      if (m.isFree) nameTop.append(el('span', 'badge badge-openai mono', 'FREE'));
      nameTd.append(nameTop, el('div', 'mono muted', m.modelId, null, { fontSize: '11px' }));
      const ctxTd = el('td', 'mono', m.contextWindow ? `${Number(m.contextWindow).toLocaleString()} tok` : '—');
      const capTd = el('td'); capTd.append(buildCapBadges(m));
      const thinkTd = el('td'); thinkTd.append(buildThinkingSelect(m, ctx, onErr));
      tr.append(showTd, nameTd, ctxTd, capTd, thinkTd);
      rowRefs.push({ id: m.id, tr, cb });
      return tr;
    });
    tbody.replaceChildren(...rows); syncBars();
  };

  for (const [id, lbl] of CHIPS) { const b = el('button', `subtab-btn${id === chip ? ' is-active' : ''}`, lbl, { type: 'button' }); b.addEventListener('click', () => { chip = id; paintRows(); }); chipBtns.set(id, b); chipBar.append(b); }
  bulkBar.append(
    mkBtn('Enable :free', 'btn-primary', () => applyVis(() => sel.selectFreeOnly())),
    mkBtn('Select Filtered', null, () => applyVis(() => sel.setFilteredVisibility(filteredIds, true))),
    mkBtn('Deselect Filtered', 'btn-ghost', () => applyVis(() => sel.setFilteredVisibility(filteredIds, false))),
  );
  selBar.append(
    selBadge,
    mkBtn('Show Selected', null, () => applyVis(() => sel.setSelectedVisibility(true))),
    mkBtn('Hide Selected', 'btn-ghost', () => applyVis(() => sel.setSelectedVisibility(false))),
    mkBtn('Clear', 'btn-ghost', () => { sel.clearSelection(); syncRowStates(); }),
  );
  resetBtn = mkBtn('Reset', 'btn-ghost', () => applyVis(() => sel.resetDraft()));
  applyBtn = mkBtn('Apply Changes', 'btn-primary', () => runApply());
  persistBar.append(resetBtn, applyBtn); actionRow.append(selBar, persistBar);
  search.addEventListener('input', () => { query = search.value; paintRows(); });
  card.addEventListener('keydown', (ev) => { ev.stopPropagation?.(); onKeyDown(ev); });
  document.addEventListener?.('keydown', onKeyDown);
  controls.append(search, chipBar, bulkBar);
  card.append(head, controls, actionRow, hint, scrollWrap);
  container.replaceChildren(card); paintRows();
}
