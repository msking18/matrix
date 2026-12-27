/** @fileoverview Full-catalog Vault model visibility, multi-select, filter, and thinking level controls. */
import { h } from '../core/dom.js';
import { mxButton, mxSegmented } from '../core/mx-primitives.js';
import { createModelSelectionController } from './vault-model-selection.js';
import { createModelContextMenu } from './vault-model-context-menu.js';
import { clampThinkingLevel, getSupportedThinkingLevels } from '../llm/thinking-levels.helper.js';

const CHIPS = [['all', 'All'], ['enabled', 'Enabled'], ['free', 'Free'], ['thinking', 'Thinking']];

function buildThinkingSelect(m, ctx, onError) {
  const opts = getSupportedThinkingLevels(m.provider, m.modelId, m.supportsThinking);
  const sel = h('select', {
    className: 'mx-select mx-mono',
    disabled: !m.supportsThinking,
    onChange: async () => {
      const prev = m.defaultThinkingLevel || 'auto';
      sel.disabled = true;
      try {
        await ctx.invokeIpc('vault:setModelPreferences', { modelRecordId: m.id, provider: m.provider, modelId: m.modelId, defaultThinkingLevel: sel.value });
        m.defaultThinkingLevel = sel.value;
        await ctx?.refreshModels?.();
      } catch (err) { sel.value = prev; onError(err); } finally { if (sel.isConnected) sel.disabled = !m.supportsThinking; }
    },
  }, opts.map(([v, lbl]) => h('option', { value: v }, lbl)));
  sel.value = m.supportsThinking ? clampThinkingLevel(m.defaultThinkingLevel || 'auto', opts) : 'off';
  return sel;
}

function buildCapBadges(m) {
  const tags = [];
  for (const [flag, lbl] of [[m.supportsTools, 'tools'], [m.supportsThinking, 'thinking'], [m.supportsCaching, 'caching'], [m.isLoadedInVram, 'VRAM']]) {
    if (flag) tags.push(h('span', { className: 'mx-tag' }, lbl));
  }
  if (!tags.length) tags.push(h('span', { className: 'mx-meta-line' }, 'standard'));
  return h('div', { className: 'mx-inline-actions' }, tags);
}

/** Renders the per-key model catalog with master toggle, filters, Shift+A, and context menu. */
export function renderVaultModelCatalog(container, ctx, state) {
  const models = Array.isArray(state?.models) ? state.models : [];
  const sel = createModelSelectionController(models);
  const ctxMenu = createModelContextMenu();
  let query = '', chip = 'all', rowRefs = [], filteredIds = [];

  const titleEl = h('h3', { className: 'mx-sec-title' });
  const srcBadge = state?.source ? h('span', { className: 'mx-tag', dataset: { tone: state.source === 'live' ? 'ok' : 'warn' } }, `source: ${state.source}`) : null;
  const card = h('section', { className: 'mx-catalog-wrap', tabIndex: -1 });
  const cleanup = () => { ctxMenu.close(); document.removeEventListener?.('keydown', onKeyDown); };

  const search = h('input', {
    className: 'mx-input mx-mono',
    type: 'text',
    placeholder: 'Filter by model ID or name...',
    onInput: () => { query = search.value; paintRows(); },
  });
  const selBadge = h('span', { className: 'mx-tag', dataset: { tone: 'warn' } }, '0 selected');
  const selBar = h('div', { className: 'mx-inline-actions', hidden: true });
  const masterCb = h('input', { type: 'checkbox', title: 'Check or uncheck all filtered models' });
  masterCb.type = 'checkbox';
  masterCb.setAttribute?.('aria-label', 'Toggle all visible models');

  const tbody = h('tbody');
  const scrollWrap = h('div', { className: 'mx-catalog-scroll' },
    h('table', { className: 'mx-table' },
      h('thead', null, h('tr', null,
        h('th', null, h('label', { className: 'mx-inline-actions' }, masterCb, 'Show')),
        h('th', null, 'Model'),
        h('th', null, 'Context'),
        h('th', null, 'Capabilities'),
        h('th', null, 'Default Thinking'),
      )),
      tbody,
    ),
  );
  scrollWrap.addEventListener?.('scroll', () => ctxMenu.close());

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
    masterCb.disabled = cs.total === 0;
    masterCb.checked = cs.checked;
    masterCb.indeterminate = cs.indeterminate;
    selBar.hidden = nSel === 0;
    selBadge.textContent = `${nSel} selected`;
    resetBtn.hidden = dirty === 0;
    resetBtn.disabled = dirty === 0;
    applyBtn.disabled = dirty === 0;
    applyBtn.textContent = dirty > 0 ? `Apply Changes (${dirty})` : 'Apply Changes';
  };

  const syncRowStates = () => {
    for (const { id, tr, cb } of rowRefs) {
      cb.checked = sel.isVisible(id);
      if (tr.classList?.toggle) tr.classList.toggle('is-selected', sel.isSelected(id));
      else tr.className = `mx-catalog-row${sel.isSelected(id) ? ' is-selected' : ''}`;
    }
    syncBars();
  };

  const applyVis = (fn) => { fn(); if (chip === 'enabled') paintRows(); else syncRowStates(); };
  const runApply = async () => {
    applyBtn.disabled = true;
    try {
      await ctx.invokeIpc('vault:bulkSetModelVisibility', { apiKeyId: state.apiKeyId, ...sel.buildBulkPayload() });
      sel.commitSaved();
      await ctx?.refreshModels?.();
      ctx?.showToast?.(`Saved ${sel.getVisibleCount()} visible model(s)`);
      if (chip === 'enabled') paintRows(); else syncRowStates();
    } catch (err) { onErr(err); syncBars(); }
  };

  const openRowMenu = (ev, id) => {
    ev.preventDefault?.();
    sel.ensureRowSelectedForContext(id);
    syncRowStates();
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

  masterCb.addEventListener('click', () => {
    const cs = sel.getFilteredCheckState(filteredIds);
    applyVis(() => sel.setFilteredVisibility(filteredIds, !cs.checked));
  });

  const paintRows = () => {
    const filtered = getFiltered();
    filteredIds = filtered.map((m) => m.id);
    if (!filtered.length) {
      rowRefs = [];
      tbody.replaceChildren(h('tr', null, h('td', { colSpan: 5, className: 'mx-small' }, models.length ? 'No models match the current filter.' : 'No models discovered for this API key.')));
      syncBars();
      return;
    }
    rowRefs = [];
    const rows = filtered.map((m) => {
      const cb = h('input', {
        type: 'checkbox',
        checked: sel.isVisible(m.id),
        onClick: (ev) => {
          if (ev.ctrlKey || ev.metaKey) { ev.preventDefault(); sel.selectRow(m.id, filteredIds, { ctrlKey: true }); syncRowStates(); return; }
          sel.toggleVisibility(m.id, filteredIds, { shiftKey: ev.shiftKey });
          if (chip === 'enabled') paintRows(); else syncRowStates();
        },
      });
      cb.type = 'checkbox';
      const tr = h('tr', {
        className: `mx-catalog-row is-selectable${sel.isSelected(m.id) ? ' is-selected' : ''}`,
        onClick: (ev) => {
          if (ev.target?.closest?.('input, select, button')) return;
          sel.selectRow(m.id, filteredIds, { ctrlKey: ev.ctrlKey, metaKey: ev.metaKey, shiftKey: ev.shiftKey });
          syncRowStates();
        },
        onContextmenu: (ev) => openRowMenu(ev, m.id),
      },
        h('td', null, cb),
        h('td', null,
          h('div', { className: 'mx-inline-actions' },
            h('strong', null, m.displayName || m.modelId),
            m.isFree ? h('span', { className: 'mx-tag', dataset: { tone: 'ok' } }, 'FREE') : null,
          ),
          h('div', { className: 'mx-meta-line' }, m.modelId),
        ),
        h('td', { className: 'mx-mono mx-tabular' }, m.contextWindow ? `${Number(m.contextWindow).toLocaleString()} tok` : '—'),
        h('td', null, buildCapBadges(m)),
        h('td', null, buildThinkingSelect(m, ctx, onErr)),
      );
      rowRefs.push({ id: m.id, tr, cb });
      return tr;
    });
    tbody.replaceChildren(...rows);
    syncBars();
  };

  resetBtn = mxButton({ label: 'Reset', variant: 'ghost', size: 'sm', onClick: () => applyVis(() => sel.resetDraft()) });
  applyBtn = mxButton({ label: 'Apply Changes', variant: 'primary', size: 'sm', onClick: () => { void runApply(); } });

  selBar.append(
    selBadge,
    mxButton({ label: 'Show Selected', size: 'sm', onClick: () => applyVis(() => sel.setSelectedVisibility(true)) }),
    mxButton({ label: 'Hide Selected', variant: 'ghost', size: 'sm', onClick: () => applyVis(() => sel.setSelectedVisibility(false)) }),
    mxButton({ label: 'Clear', variant: 'ghost', size: 'sm', onClick: () => { sel.clearSelection(); syncRowStates(); } }),
  );

  card.addEventListener('keydown', (ev) => { ev.stopPropagation?.(); onKeyDown(ev); });
  document.addEventListener?.('keydown', onKeyDown);

  card.append(
    h('div', { className: 'mx-tool-head' },
      h('div', { className: 'mx-inline-actions' }, titleEl, srcBadge),
      mxButton({ label: 'Close', variant: 'ghost', size: 'sm', onClick: () => { cleanup(); state?.onClose ? state.onClose() : container.replaceChildren(); } }),
    ),
    ...(state?.error ? [h('div', { className: 'mx-tag', dataset: { tone: 'danger' }, role: 'alert' }, `Live model discovery failed: ${state.error}`)] : []),
    h('div', { className: 'mx-catalog-controls' },
      search,
      mxSegmented({ items: CHIPS, value: chip, ariaLabel: 'Model filter', onChange: (v) => { chip = v; paintRows(); } }),
      mxButton({ label: 'Enable :free', variant: 'primary', size: 'sm', onClick: () => applyVis(() => sel.selectFreeOnly()) }),
      mxButton({ label: 'Select Filtered', size: 'sm', onClick: () => applyVis(() => sel.setFilteredVisibility(filteredIds, true)) }),
      mxButton({ label: 'Deselect Filtered', variant: 'ghost', size: 'sm', onClick: () => applyVis(() => sel.setFilteredVisibility(filteredIds, false)) }),
    ),
    h('div', { className: 'mx-tool-head' }, selBar, h('div', { className: 'mx-inline-actions' }, resetBtn, applyBtn)),
    h('div', { className: 'mx-meta-line' }, 'Header checkbox toggles all filtered · Ctrl/Cmd+Click or Shift+Click to multi-select · Shift+A selects all filtered · Right-click for menu'),
    scrollWrap,
  );
  container.replaceChildren(card);
  paintRows();
}
