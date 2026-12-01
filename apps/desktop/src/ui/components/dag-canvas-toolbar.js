/**
 * @fileoverview Interactive DAG Canvas toolbar with Pan/Select toggle, semantic zoom,
 * group/provider filters, auto-layout selector, node/edge/group actions, and Automations trigger (`ADR D14`).
 */
import { addOpts, mk, PROVIDERS } from './dag-workbench-drawer.js';

const SORT_OPTIONS = [
  ['', 'Sort / Layout ▾'],
  ['topology', 'Topology (BFS)'],
  ['phase', 'Phase Columns'],
  ['group', 'Group Clusters'],
  ['chronological', 'Chronological'],
  ['provider', 'Provider Swimlanes'],
  ['reset', 'Reset Layout'],
];

const mkBtn = (cls, text, onclick, aria) => {
  const b = mk('button', cls, text, null, { type: 'button', onclick });
  if (aria) b.setAttribute('aria-label', aria);
  return b;
};

/**
 * Builds the top DAG canvas control bar and returns element refs for dynamic updates.
 * @param {Record<string, any>} ctx Shell context.
 * @param {Record<string, any>} uiState Shared canvas UI state.
 * @param {Record<string, Function>} handlers Toolbar action callbacks.
 */
export function buildDagToolbar(ctx, uiState, handlers) {
  const bar = mk('div', 'dag-toolbar', null, { flexShrink: '0' });

  const syncModeBtn = () => {
    const isSel = uiState.toolMode === 'select';
    modeBtn.className = isSel ? 'btn btn-sm btn-primary' : 'btn btn-sm';
    modeBtn.textContent = isSel ? 'Select ⬚' : 'Pan ✋';
  };
  const modeBtn = mkBtn('btn btn-sm', 'Pan ✋', () => {
    uiState.toolMode = uiState.toolMode === 'select' ? 'pan' : 'select';
    syncModeBtn();
    handlers.onModeChange?.(uiState.toolMode);
  }, 'Toggle Pan or Box Select mode');
  syncModeBtn();

  const zoomBtn = mkBtn('btn btn-sm btn-primary', `Zoom: ${uiState.zoomMode}`, () => {
    uiState.zoomMode = uiState.zoomMode === 'MICRO' ? 'MACRO' : 'MICRO';
    zoomBtn.textContent = `Zoom: ${uiState.zoomMode}`;
    void handlers.onRefresh?.();
  });

  const hideBtn = mkBtn('btn btn-sm', `Hide Completed: ${uiState.hideCompleted ? 'ON' : 'OFF'}`, () => {
    uiState.hideCompleted = !uiState.hideCompleted;
    hideBtn.textContent = `Hide Completed: ${uiState.hideCompleted ? 'ON' : 'OFF'}`;
    handlers.onDraw?.();
  });

  const groupSel = addOpts(mk('select', 'select select-inline', null, null, {
    onchange: () => { uiState.group = groupSel.value; handlers.onDraw?.(); },
  }), [['all', 'Group: all']]);

  const provSel = addOpts(mk('select', 'select select-inline', null, null, {
    onchange: () => { uiState.provider = provSel.value; handlers.onDraw?.(); },
  }), ['all', ...PROVIDERS].map((p) => [p, `Provider: ${p}`]));

  const sortSel = addOpts(mk('select', 'select select-inline', null, null, {
    onchange: () => {
      const mode = sortSel.value;
      sortSel.value = '';
      if (mode) void handlers.onSortLayout?.(mode);
    },
  }), SORT_OPTIONS);
  sortSel.setAttribute('aria-label', 'Sort or auto-layout nodes');

  const searchIn = mk('input', 'input', null, { maxWidth: '190px' }, {
    type: 'search',
    value: uiState.search || '',
    placeholder: 'Filter conversation, phase, model...',
    oninput: () => { uiState.search = searchIn.value; void handlers.onRefresh?.(); },
  });

  const purgeBtn = mkBtn('btn btn-sm btn-danger', 'Purge Temp', async () => {
    await handlers.onPurgeTemp?.();
  }, 'Purge temporary nodes');
  purgeBtn.style.display = 'none';
  purgeBtn.disabled = true;

  const statusLbl = mk('span', 'mono muted', '', { marginLeft: 'auto', fontSize: '11px' });

  bar.append(
    modeBtn,
    zoomBtn,
    hideBtn,
    groupSel,
    provSel,
    sortSel,
    searchIn,
    mkBtn('btn btn-sm btn-primary', '+ Conversation', () => handlers.onCreateConversation?.(false)),
    mkBtn('btn btn-sm', '+ Temp Node', () => handlers.onCreateConversation?.(true)),
    mkBtn('btn btn-sm', 'Import ⬇', () => handlers.onImport?.(), 'Import external conversations'),
    mkBtn('btn btn-sm', 'Link 🔗', () => handlers.onOpenLinkModal?.()),
    mkBtn('btn btn-sm', 'Automations ⚡', () => handlers.onOpenAutomations?.()),
    purgeBtn,
    statusLbl,
  );

  return { bar, modeBtn, zoomBtn, hideBtn, groupSel, provSel, sortSel, searchIn, purgeBtn, statusLbl };
}
