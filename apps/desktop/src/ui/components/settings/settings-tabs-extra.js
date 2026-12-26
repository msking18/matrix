/** @fileoverview Settings tabs 4-6: Appearance, Keyboard Shortcuts, and Data & Archive Manager. */
import { h } from '../core/dom.js';
import { mxButton, mxEmptyState, mxSwitch } from '../core/mx-primitives.js';
import { openMxConfirmDialog } from '../core/mx-overlays.js';
import { attachBrowseButton } from '../modals/folder-picker-modal.js';
import {
  DEFAULT_SHORTCUTS, findShortcutConflicts, formatKeyEventChord,
  normalizeChord, resolveShortcuts, SHORTCUT_META,
} from '../core/keyboard-shortcuts.js';

function mkField(lbl, ctrl, path, fieldCtx) {
  const showOv = fieldCtx?.getScope?.() === 'project' && Array.isArray(path);
  const isOv = showOv ? fieldCtx.isOverridden(path) : false;
  return h('div', { className: 'mx-field' },
    h('div', { className: 'mx-field-label-row' },
      h('label', { className: 'mx-field-label' }, lbl),
      showOv ? h('span', { className: 'mx-inline-actions' },
        h('span', { className: 'mx-override-tag', dataset: { overridden: String(isOv) } }, isOv ? 'overridden' : 'inherited'),
        isOv ? h('button', { className: 'mx-field-reset-btn', type: 'button', textContent: 'Reset', onClick: () => { void fieldCtx.resetField(path); } }) : null,
      ) : null,
    ),
    ctrl,
  );
}

function mkSel(opts, val, onChange) {
  const sel = h('select', {
    className: 'mx-select',
    onChange: () => onChange(sel.value),
  }, opts.map(([v, l]) => h('option', { value: v }, l)));
  sel.value = val;
  return sel;
}

/** Renders Tab 4: Workspace Defaults, Density, Theme, Font Size, and Composer Behavior. */
export function renderAppearanceTab(host, draft, setField, ctx, fieldCtx = null) {
  const fontIn = h('input', {
    className: 'mx-input mx-mono mx-tabular',
    type: 'number',
    min: '11',
    max: '18',
    value: String(draft.fontSizePx ?? 13),
    onInput: () => setField(['fontSizePx'], Number(fontIn.value), { debounce: true }),
  });

  const dirIn = h('input', {
    className: 'mx-input mx-mono',
    type: 'text',
    value: draft.defaultProjectsDir || '',
    placeholder: 'Optional default parent folder for new projects',
    onInput: () => setField(['defaultProjectsDir'], dirIn.value, { debounce: true }),
  });

  const appearanceCard = h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'Appearance & Interface'),
    h('div', { className: 'mx-form-grid' },
      mkField('Theme', mkSel([
        ['graphite', 'Graphite (Dark)'],
        ['ink', 'Ink (Deep Dark)'],
        ['contrast', 'Contrast (High Contrast)'],
        ['dusk', 'Dusk (Mid-Tone)'],
        ['mochi', 'Sakura Mochi (Light)'],
        ['system', 'System (Follow OS)'],
      ], draft.uiTheme || 'graphite', (v) => setField(['uiTheme'], v)), ['uiTheme'], fieldCtx),
      mkField('Interface Density', mkSel([['compact', 'Compact'], ['cozy', 'Cozy (Default)'], ['comfortable', 'Comfortable']], draft.uiDensity || 'cozy', (v) => setField(['uiDensity'], v)), ['uiDensity'], fieldCtx),
      mkField('Base UI Font Size (px)', fontIn, ['fontSizePx'], fieldCtx),
      mkField('Chat Composer Send Key', mkSel([['ctrl-enter', 'Ctrl / Cmd + Enter'], ['enter', 'Enter (Shift+Enter for newline)']], draft.composerSendKey || 'ctrl-enter', (v) => setField(['composerSendKey'], v)), ['composerSendKey'], fieldCtx),
    ),
  );

  const workspaceCard = h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'Workspace & Conversations'),
    h('div', { className: 'mx-form-grid' },
      mkField('Default Start Screen', mkSel([['launchpad', 'Home (Ctrl+0)'], ['dag', 'Active Conversation Graph (Ctrl+1)']], draft.defaultStartView || 'launchpad', (v) => setField(['defaultStartView'], v)), ['defaultStartView'], fieldCtx),
      mkField('Imported Conversation Mode', mkSel([['forkable', 'Forkable / Continuable DAG'], ['read-only', 'Read-Only Reference Graph']], draft.importedGraphMode || 'forkable', (v) => setField(['importedGraphMode'], v)), ['importedGraphMode'], fieldCtx),
    ),
    mkField('Default New-Project Parent Directory', attachBrowseButton(ctx, dirIn, { title: 'Default Projects Folder' }), ['defaultProjectsDir'], fieldCtx),
  );

  const autoHydrateWrap = h('div', null,
    mxSwitch({ label: 'Auto-Hydrate Built-in Project Context', checked: draft.agMemoryAutoHydrate ?? true, onChange: (v) => setField(['agMemoryAutoHydrate'], v) }),
  );
  autoHydrateWrap.hidden = (draft.memoryBackend || 'builtin') !== 'builtin';
  const memoryCard = h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'Project Memory'),
    h('div', { className: 'mx-form-grid' },
      mkField('Memory Backend', mkSel([['builtin', 'Built-in (.ag-memory-mcp SQLite)'], ['mcp', 'External Memory MCP (BYO)'], ['none', 'Disabled']], draft.memoryBackend || 'builtin', (v) => {
        autoHydrateWrap.hidden = v !== 'builtin';
        setField(['memoryBackend'], v);
      }), ['memoryBackend'], fieldCtx),
    ),
    autoHydrateWrap,
  );

  host.replaceChildren(appearanceCard, workspaceCard, memoryCard);
}

/** Renders Tab 5: Keyboard Shortcuts Reference, Click-to-Record Rebinding, Conflict Warnings & Reset. */
export function renderShortcutsTab(host, draft, setField, fieldCtx = null) {
  let stopRecording = null;
  const cleanupRec = () => {
    stopRecording?.();
    stopRecording = null;
    if (typeof document !== 'undefined' && document.body?.dataset) delete document.body.dataset.recordingShortcut;
  };
  const labelById = new Map(SHORTCUT_META);

  const paint = () => {
    const current = resolveShortcuts(draft);
    const conflicts = findShortcutConflicts(current);
    const grid = h('div', { className: 'mx-form-grid' }, SHORTCUT_META.map(([key, lbl]) => {
      const inp = h('input', {
        className: 'mx-input mx-mono', type: 'text', value: current[key] || '', 'aria-label': `${lbl} shortcut`,
        onInput: () => setField(['shortcuts', key], normalizeChord(inp.value) || inp.value, { debounce: true }),
      });
      const recBtn = h('button', {
        className: 'mx-btn mx-btn--sm', type: 'button', textContent: 'Record',
        onClick: () => {
          cleanupRec();
          if (typeof document !== 'undefined' && document.body?.dataset) document.body.dataset.recordingShortcut = 'true';
          recBtn.textContent = 'Press keys…';
          const onKey = (ev) => {
            if (ev.key === 'Escape') { ev.preventDefault(); cleanupRec(); recBtn.textContent = 'Record'; return; }
            const chord = formatKeyEventChord(ev);
            if (!chord) return;
            ev.preventDefault();
            ev.stopPropagation();
            cleanupRec();
            draft.shortcuts = { ...(draft.shortcuts || {}), [key]: chord };
            setField(['shortcuts', key], chord);
            paint();
          };
          window.addEventListener('keydown', onKey, true);
          stopRecording = () => window.removeEventListener('keydown', onKey, true);
        },
      });
      const conflictIds = conflicts[key];
      const warn = conflictIds?.length
        ? h('span', { className: 'mx-tag', dataset: { tone: 'warn' } }, `Conflicts with ${conflictIds.map((c) => labelById.get(c) || c).join(', ')}`)
        : null;
      return mkField(lbl, h('div', { className: 'mx-field' }, h('div', { className: 'mx-inline-actions' }, inp, recBtn), warn), ['shortcuts', key], fieldCtx);
    }));
    const resetBtn = mxButton({
      label: 'Reset to Defaults', size: 'sm',
      onClick: () => {
        cleanupRec();
        draft.shortcuts = { ...DEFAULT_SHORTCUTS };
        setField(['shortcuts'], { ...DEFAULT_SHORTCUTS });
        paint();
      },
    });
    host.replaceChildren(h('section', { className: 'mx-settings-card' },
      h('div', { className: 'mx-tool-head' },
        h('div', { className: 'mx-field' },
          h('h3', { className: 'mx-sec-title' }, 'Global Keyboard Shortcuts'),
          h('div', { className: 'mx-small' }, 'Click Record and press a key chord (Esc to cancel), or edit chords directly.'),
        ),
        resetBtn,
      ),
      grid,
    ));
  };
  paint();
}

/** Renders Tab 6: Unified Archive Manager (Workspaces, Quick Chat, DAG Nodes) + Export/Import. */
export async function renderDataArchiveTab(host, draft, ctx, onImportJson, onReloadTab) {
  host.replaceChildren(h('div', { className: 'mx-small mx-mono' }, 'Loading archived items...'));
  const [regRes, impRes, dagRes] = await Promise.allSettled([
    ctx.invokeIpc('workspace:listRegistry', { includeArchived: true }),
    ctx.invokeIpc('quickChat:list', { includeArchived: true }),
    ctx.invokeIpc('conversation:listArchived'),
  ]);
  const archWs = regRes.status === 'fulfilled' ? (regRes.value?.archived || []) : [];
  const archImp = impRes.status === 'fulfilled' ? (impRes.value?.archived || []) : [];
  const archNodes = dagRes.status === 'fulfilled' ? (dagRes.value?.nodes || []) : [];

  const mkRow = (title, meta, onRestore, onDelete) => h('div', { className: 'mx-list-row' },
    h('div', { className: 'mx-field' },
      h('strong', null, title),
      h('span', { className: 'mx-meta-line' }, meta),
    ),
    h('div', { className: 'mx-inline-actions' },
      mxButton({ label: 'Restore', size: 'sm', onClick: async (ev) => { ev.currentTarget.disabled = true; await onRestore(); await onReloadTab(); } }),
      mxButton({ label: 'Delete', variant: 'danger', size: 'sm', onClick: onDelete }),
    ),
  );

  const total = archWs.length + archImp.length + archNodes.length;
  const archItems = [];
  for (const w of archWs) {
    archItems.push(mkRow(`Workspace: ${w.workspaceName}`, w.workspaceDir,
      async () => { await ctx.invokeIpc('workspace:setArchived', { workspaceDir: w.workspaceDir, archived: false }); ctx.showToast?.(`Restored ${w.workspaceName}`); },
      () => openMxConfirmDialog({
        title: 'Remove workspace',
        message: `Unlink "${w.workspaceName}" from Matrix? Source files on disk are never deleted.`,
        confirmLabel: 'Remove',
        destructive: true,
        onConfirm: async () => { await ctx.invokeIpc('workspace:remove', { workspaceDir: w.workspaceDir, deleteWorktrees: false }); ctx.showToast?.(`Removed ${w.workspaceName}`); await onReloadTab(); },
      }),
    ));
  }
  for (const c of archImp) {
    archItems.push(mkRow(`Quick Chat: ${c.title}`, `${c.provider}/${c.modelId} · archived ${String(c.archivedAt || '').slice(0, 10)}`,
      async () => { await ctx.invokeIpc('quickChat:setArchived', { conversationId: c.id, archived: false }); await ctx.refreshQuickChats?.(); ctx.showToast?.(`Restored "${c.title}"`); },
      () => openMxConfirmDialog({
        title: 'Delete quick chat',
        message: `Permanently delete "${c.title}" and its transcript?`,
        confirmLabel: 'Delete permanently',
        destructive: true,
        onConfirm: async () => { await ctx.invokeIpc('quickChat:delete', { conversationId: c.id }); await ctx.refreshQuickChats?.(); ctx.showToast?.(`Deleted "${c.title}"`); await onReloadTab(); },
      }),
    ));
  }
  for (const n of archNodes) {
    archItems.push(mkRow(`DAG Node: ${n.title}`, `${n.activeProvider}/${n.activeModelId} · ${n.id}`,
      async () => { await ctx.invokeIpc('conversation:setArchived', { nodeId: n.id, archived: false, cascade: false }); ctx.showToast?.(`Restored node "${n.title}"`); },
      () => openMxConfirmDialog({
        title: 'Delete conversation node',
        message: `Permanently delete "${n.title}"? Direct children are reparented.`,
        confirmLabel: 'Delete node',
        destructive: true,
        onConfirm: async () => { await ctx.invokeIpc('conversation:deleteNode', { nodeId: n.id, cascade: false }); ctx.showToast?.(`Deleted node "${n.title}"`); await onReloadTab(); },
      }),
    ));
  }

  const archCard = h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, `Archive Manager (${total} items)`),
    archItems.length ? archItems : mxEmptyState({ title: 'Archive is empty', description: 'Archived workspaces, quick chats, and conversation nodes appear here.' }),
  );

  const impIn = h('input', {
    type: 'file',
    accept: '.json,application/json',
    hidden: true,
    onChange: async () => {
      const f = impIn.files?.[0]; impIn.value = '';
      if (!f) return;
      try { await onImportJson(JSON.parse(await f.text())); } catch (e) { ctx.showToast?.(`Import failed: ${e instanceof Error ? e.message : String(e)}`, 'error'); }
    },
  });

  const toolsCard = h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'Settings Portability & Maintenance'),
    h('div', { className: 'mx-inline-actions' },
      mxButton({
        label: 'Export Settings JSON',
        size: 'sm',
        onClick: () => {
          const url = URL.createObjectURL(new Blob([JSON.stringify(draft, null, 2)], { type: 'application/json' }));
          const a = h('a', { href: url, download: 'matrix-settings.json' });
          document.body.append(a); a.click(); a.remove(); URL.revokeObjectURL(url);
        },
      }),
      mxButton({ label: 'Import Settings JSON', size: 'sm', onClick: () => impIn.click() }),
      impIn,
      mxButton({
        label: 'Purge Temporary Nodes',
        variant: 'danger',
        size: 'sm',
        onClick: async () => {
          const r = await ctx.invokeIpc('conversation:purgeTempNodes', {});
          ctx.showToast?.(`Purged ${r?.purgedCount ?? 0} temporary node(s)`);
        },
      }),
    ),
  );
  host.replaceChildren(archCard, toolsCard);
}
