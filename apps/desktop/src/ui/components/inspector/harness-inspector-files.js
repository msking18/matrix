/** @fileoverview Inspector Files tab renderer: collapsible multi-root tree, fuzzy search, and chat-touched list. */
import { h } from '../core/dom.js';
import { icon } from '../core/icon.js';
import { fileExtColorClass } from '../core/code-highlighter.js';
import { openFileViewerModal } from '../modals/file-viewer-modal.js';
import { buildRowActions, buildStatusMark, createInspectorFileTree } from './inspector-file-tree.js';

const ACTION_RANK = { ATTACHED: 1, READ: 2, EDITED: 3, DELETED: 3, CREATED: 4 };
const WRITE_TOOLS = new Set(['write_file', 'create_file', 'write_to_file']);
const EDIT_TOOLS = new Set(['edit_file', 'apply_patch', 'patch_file', 'replace_file_content', 'multi_replace_file_content']);
const DELETE_TOOLS = new Set(['delete_file', 'remove_file']);
const READ_TOOLS = new Set(['read_file', 'view_file', 'get_file', 'open_file', 'inspect_file', 'inspect_image']);

/** Classifies a tool name into a conversation file action badge. */
export function classifyFileToolAction(toolName, fallback = 'EDITED') {
  const t = String(toolName || '').toLowerCase();
  if (WRITE_TOOLS.has(t)) return 'CREATED';
  if (EDIT_TOOLS.has(t)) return 'EDITED';
  if (DELETE_TOOLS.has(t)) return 'DELETED';
  if (READ_TOOLS.has(t)) return 'READ';
  return fallback;
}

/** Extracts a file path from tool arguments if the tool operates on an individual file. */
export function extractFileArgPath(toolName, rawArgs) {
  const t = String(toolName || '').toLowerCase();
  if (!WRITE_TOOLS.has(t) && !EDIT_TOOLS.has(t) && !DELETE_TOOLS.has(t) && !READ_TOOLS.has(t)) return '';
  let args = rawArgs;
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch { return ''; } }
  if (!args || typeof args !== 'object') return '';
  const cand = args.filePath ?? args.path ?? args.file_path ?? args.targetFile ?? args.target_file ?? args.TargetFile ?? args.AbsolutePath;
  return typeof cand === 'string' ? cand.trim() : '';
}

/** Merges a file touch into `map`, preserving higher-priority actions and any diff text. */
export function mergeConversationFile(map, filePath, { diffText = '', toolName = '', action } = {}) {
  const fp = String(filePath || '').trim();
  if (!fp || fp === '..' || fp.startsWith('../') || fp.startsWith('..\\')) return;
  const prev = map.get(fp);
  const nextAct = action || classifyFileToolAction(toolName, 'EDITED');
  const keepPrev = prev
    && nextAct !== 'DELETED'
    && !(prev.action === 'DELETED' && (nextAct === 'CREATED' || nextAct === 'EDITED'))
    && (prev.action === 'DELETED' || (ACTION_RANK[prev.action] || 0) > (ACTION_RANK[nextAct] || 0));
  map.set(fp, {
    action: keepPrev ? prev.action : nextAct,
    toolName: keepPrev ? prev.toolName : (toolName || prev?.toolName || ''),
    diffText: diffText || prev?.diffText || '',
  });
}

/** Extracts all succeeded conversation-touched files (attached, read, edited, created) from a transcript array. */
export function extractTranscriptFiles(transcript) {
  const map = new Map();
  for (const entry of Array.isArray(transcript) ? transcript : []) {
    for (const fp of Array.isArray(entry?.files) ? entry.files : []) mergeConversationFile(map, fp, { action: 'ATTACHED' });
    for (const att of Array.isArray(entry?.attachments) ? entry.attachments : []) {
      if (att && att.kind !== 'folder' && typeof att.path === 'string') mergeConversationFile(map, att.path, { action: 'ATTACHED' });
    }
    const pendingByCall = new Map();
    let lastPending = null;
    for (const ev of Array.isArray(entry?.events) ? entry.events : []) {
      const p = ev?.payload || {}, tName = p.toolName || ev?.toolName || '', callId = p.callId || '';
      if (ev?.eventType === 'tool_start') {
        const argFp = extractFileArgPath(tName, p.arguments ?? p.args);
        if (argFp) {
          const rec = { filePath: argFp, toolName: tName };
          if (callId) pendingByCall.set(callId, rec);
          lastPending = rec;
        }
      } else if (ev?.eventType === 'tool_diff' && p.filePath) {
        mergeConversationFile(map, p.filePath, { diffText: p.diffText || '', toolName: tName || 'edit_file' });
      } else if (ev?.eventType === 'tool_result') {
        const pending = callId ? pendingByCall.get(callId) : lastPending;
        if (callId) pendingByCall.delete(callId);
        if (pending === lastPending) lastPending = null;
        if (p.ok === false || p.error) continue;
        const fp = p.editedFile || pending?.filePath;
        if (fp) mergeConversationFile(map, fp, { toolName: tName || pending?.toolName || 'edit_file' });
      }
    }
  }
  return map;
}

function splitPathParts(filePath) {
  const norm = String(filePath || '').replace(/\\/g, '/');
  const idx = norm.lastIndexOf('/');
  return { name: idx >= 0 ? norm.slice(idx + 1) : norm, parent: idx > 0 ? norm.slice(0, idx) : '' };
}

function renderFlatFileList(box, items, { ctx, onMentionPath, conversationId }) {
  const list = h('div', { className: 'ft-list' });
  for (const { filePath, meta } of items) {
    const { name, parent } = splitPathParts(filePath);
    const row = h('div', {
      className: 'ft-row ft-flat-row',
      role: 'button',
      tabIndex: 0,
      title: filePath,
      onClick: () => openFileViewerModal(ctx, {
        filePath, diffText: meta?.diffText || '', initialTab: meta?.diffText ? 'diff' : 'file',
        isDeleted: meta?.action === 'DELETED', conversationId,
      }),
      onKeydown: (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); row.click(); } },
    },
      h('span', { className: `ft-ic ${fileExtColorClass(filePath)}` }, icon('file', { size: 16 })),
      h('span', { className: 'ft-flat-main' },
        h('span', { className: 'ft-name' }, name),
        parent ? h('span', { className: 'ft-parent mx-mono' }, parent) : null,
      ),
      meta?.action ? buildStatusMark(meta.action) : null,
      buildRowActions(filePath, false, ctx, onMentionPath),
    );
    list.append(row);
  }
  box.replaceChildren(list);
}

/** Renders the Inspector Files tab with unified switcher, lazy multi-root tree, and fuzzy search. */
export function renderInspectorFilesTab(host, { ctx, modifiedFiles, scope = 'chat', treeState, onScopeChange, onMentionPath, conversationId }) {
  const mode = scope === 'workspace' ? 'workspace' : 'chat';
  const state = treeState || { expanded: new Set(), cache: new Map(), showHidden: true, initializedRoots: false };
  if (state.showHidden === undefined) state.showHidden = true;
  const chatCount = modifiedFiles?.size || 0;

  const chatBtn = h('button', {
    className: `inspector-scope-btn${mode === 'chat' ? ' is-active' : ''}`, type: 'button',
    onClick: () => { if (mode !== 'chat') onScopeChange?.('chat'); },
  }, `This Chat (${chatCount})`);
  const wsBtn = h('button', {
    className: `inspector-scope-btn${mode === 'workspace' ? ' is-active' : ''}`, type: 'button',
    onClick: () => { if (mode !== 'workspace') onScopeChange?.('workspace'); },
  }, 'Workspace');
  const scopeBar = h('div', { className: 'inspector-scope-bar' }, chatBtn, wsBtn);

  const searchIn = h('input', {
    className: 'input mono ft-search-input',
    type: 'search',
    placeholder: mode === 'chat' ? 'Filter chat files...' : 'Search workspace files...',
  });

  const searchRow = h('div', { className: 'ft-search-row' }, searchIn);
  const contentBox = h('div', { className: 'ft-content' });
  let activeTree = null;
  let timer = null;
  let syncToggleAllBtn = () => {};

  if (mode === 'workspace') {
    const toggleAllBtn = h('button', {
      className: 'ft-tool-btn',
      type: 'button',
      title: 'Expand all folders',
      'aria-label': 'Expand all folders',
      onClick: () => { void activeTree?.toggleExpandAll?.(); },
    }, icon('chevron-down', { size: 16 }));
    syncToggleAllBtn = () => {
      const expanded = Boolean(activeTree?.hasExpandedDirs?.());
      const lbl = expanded ? 'Collapse all folders' : 'Expand all folders';
      toggleAllBtn.title = lbl;
      toggleAllBtn.setAttribute('aria-label', lbl);
      toggleAllBtn.replaceChildren(icon(expanded ? 'chevron-up' : 'chevron-down', { size: 16 }));
    };
    const hiddenBtn = h('button', {
      className: 'ft-tool-btn mx-mono',
      type: 'button',
      title: 'Show/hide dotfiles',
      'aria-label': 'Show or hide dotfiles',
      'aria-pressed': String(Boolean(state.showHidden)),
      onClick: () => {
        state.showHidden = !state.showHidden;
        hiddenBtn.setAttribute('aria-pressed', String(state.showHidden));
        if (activeTree && !searchIn.value.trim()) void activeTree.reload();
        else state.cache.clear();
      },
    }, '.*');
    searchRow.append(hiddenBtn, toggleAllBtn);
  }

  host.replaceChildren(scopeBar, searchRow, contentBox);

  const paintChatFiles = (query) => {
    const q = String(query || '').trim().toLowerCase();
    const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
    const items = [];
    for (const [filePath, meta] of (modifiedFiles?.entries?.() || [])) {
      const low = filePath.toLowerCase();
      if (!tokens.length || tokens.every((tok) => low.includes(tok))) items.push({ filePath, meta });
    }
    items.sort((a, b) => (ACTION_RANK[b.meta?.action] || 0) - (ACTION_RANK[a.meta?.action] || 0) || a.filePath.localeCompare(b.filePath));
    if (!items.length) {
      const empty = h('div', { className: 'ft-empty mx-mono' }, q ? 'No matching files in this chat.' : 'No files referenced or modified in this chat yet.');
      const browseBtn = q ? null : h('button', { className: 'btn btn-xs', type: 'button', onClick: () => onScopeChange?.('workspace') }, 'Browse Workspace Files');
      contentBox.replaceChildren(...(browseBtn ? [empty, browseBtn] : [empty]));
      return;
    }
    renderFlatFileList(contentBox, items, { ctx, onMentionPath, conversationId });
  };

  const loadFuzzyWorkspace = async (query) => {
    try {
      const res = await ctx.invokeIpc('workspace:searchFiles', { query, limit: 120 });
      if (!contentBox.isConnected) return;
      const files = Array.isArray(res?.files) ? res.files : [];
      if (!files.length) { contentBox.replaceChildren(h('div', { className: 'ft-empty mx-mono' }, 'No matching workspace files.')); return; }
      renderFlatFileList(contentBox, files.map((filePath) => ({ filePath, meta: modifiedFiles?.get?.(filePath) })), { ctx, onMentionPath, conversationId });
    } catch (err) {
      if (contentBox.isConnected) contentBox.replaceChildren(h('div', { className: 'badge badge-danger' }, err instanceof Error ? err.message : String(err)));
    }
  };

  if (mode === 'chat') {
    searchIn.addEventListener('input', () => paintChatFiles(searchIn.value));
    paintChatFiles('');
  } else {
    activeTree = createInspectorFileTree(contentBox, { ctx, modifiedFiles, treeState: state, onMentionPath, conversationId, onStateChange: syncToggleAllBtn });
    searchIn.addEventListener('input', () => {
      clearTimeout(timer);
      const q = searchIn.value.trim();
      if (!q) {
        activeTree = createInspectorFileTree(contentBox, { ctx, modifiedFiles, treeState: state, onMentionPath, conversationId, onStateChange: syncToggleAllBtn });
        return;
      }
      activeTree?.dispose?.();
      activeTree = null;
      timer = setTimeout(() => void loadFuzzyWorkspace(q), 140);
    });
  }
}
