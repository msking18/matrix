/** @fileoverview Matrix v3 DAG Canvas toolbar with two clean groups (view + create) and drawn icons. */
import { h } from '../core/dom.js';
import { addOpts, PROVIDERS } from './dag-workbench-drawer.js';
import { mxButton, mxSegmented } from '../core/mx-primitives.js';

const SORT_OPTIONS = [
  ['', 'Sort / Layout'],
  ['topology', 'Topology (BFS)'],
  ['phase', 'Phase Columns'],
  ['group', 'Group Clusters'],
  ['chronological', 'Chronological'],
  ['provider', 'Provider Swimlanes'],
  ['reset', 'Reset Layout'],
];

/** Builds the two-group v3 DAG canvas toolbar and returns element refs. */
export function buildDagToolbar(ctx, uiState, handlers) {
  const modeSeg = mxSegmented({
    items: [['select', 'Select'], ['pan', 'Pan']],
    value: uiState.toolMode === 'select' ? 'select' : 'pan',
    ariaLabel: 'Canvas interaction mode',
    onChange: (val) => {
      uiState.toolMode = val;
      handlers.onModeChange?.(val);
    },
  });

  const zoomSeg = mxSegmented({
    items: [['MACRO', 'Far'], ['MICRO', 'Near']],
    value: uiState.zoomMode === 'MACRO' ? 'MACRO' : 'MICRO',
    ariaLabel: 'Node detail level',
    onChange: (val) => {
      uiState.zoomMode = val;
      void handlers.onRefresh?.();
    },
  });

  const hideBtn = mxButton({
    label: uiState.hideCompleted ? 'Completed: hidden' : 'Completed: shown',
    size: 'sm',
    onClick: () => {
      uiState.hideCompleted = !uiState.hideCompleted;
      hideBtn.textContent = uiState.hideCompleted ? 'Completed: hidden' : 'Completed: shown';
      handlers.onDraw?.();
    },
  });

  const groupSel = addOpts(h('select', {
    className: 'mx-select',
    'aria-label': 'Filter by group',
    onChange: () => { uiState.group = groupSel.value; handlers.onDraw?.(); },
  }), [['all', 'Group: all']]);

  const provSel = addOpts(h('select', {
    className: 'mx-select',
    'aria-label': 'Filter by provider',
    onChange: () => { uiState.provider = provSel.value; handlers.onDraw?.(); },
  }), ['all', ...PROVIDERS].map((p) => [p, `Provider: ${p}`]));

  const sortSel = addOpts(h('select', {
    className: 'mx-select',
    'aria-label': 'Sort or auto-layout nodes',
    onChange: () => {
      const mode = sortSel.value;
      sortSel.value = '';
      if (mode) void handlers.onSortLayout?.(mode);
    },
  }), SORT_OPTIONS);

  const searchIn = h('input', {
    className: 'mx-input dag-search',
    type: 'search',
    value: uiState.search || '',
    placeholder: 'Filter nodes...',
    'aria-label': 'Filter conversation nodes',
    onInput: () => { uiState.search = searchIn.value; void handlers.onRefresh?.(); },
  });

  const purgeBtn = mxButton({
    label: 'Purge temp',
    variant: 'danger',
    size: 'sm',
    disabled: true,
    title: 'Purge temporary nodes',
    onClick: () => handlers.onPurgeTemp?.(),
  });
  purgeBtn.hidden = true;

  const statusLbl = h('span', { className: 'mx-small mx-tabular mx-muted' });

  const viewGroup = h('div', { className: 'dag-toolbar-group' }, modeSeg, zoomSeg, hideBtn, groupSel, provSel, sortSel, searchIn);
  const createGroup = h('div', { className: 'dag-toolbar-group' },
    statusLbl,
    mxButton({ label: 'Import', size: 'sm', iconName: 'import', title: 'Import external conversations', onClick: () => handlers.onImport?.() }),
    mxButton({ label: 'Link', size: 'sm', iconName: 'link', onClick: () => handlers.onOpenLinkModal?.() }),
    mxButton({ label: 'Temp node', size: 'sm', iconName: 'add', onClick: () => handlers.onCreateConversation?.(true) }),
    mxButton({ label: 'Conversation', variant: 'primary', size: 'sm', iconName: 'add', onClick: () => handlers.onCreateConversation?.(false) }),
    purgeBtn,
  );

  const bar = h('div', { className: 'dag-toolbar' }, viewGroup, h('span', { className: 'mx-spacer' }), createGroup);
  return { bar, modeBtn: modeSeg, zoomBtn: zoomSeg, hideBtn, groupSel, provSel, sortSel, searchIn, purgeBtn, statusLbl };
}
