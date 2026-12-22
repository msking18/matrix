/** @fileoverview Conversation-scoped Files tab renderer and transcript file extractor for the right Node Harness Inspector. */
import { openFileViewerModal } from './file-viewer-modal.js';

const ACTION_RANK = { ATTACHED: 1, READ: 2, EDITED: 3, DELETED: 3, CREATED: 4 };
const ACTION_BADGE = {
  CREATED: 'badge badge-openai',
  EDITED: 'badge badge-gold',
  DELETED: 'badge badge-danger',
  READ: 'badge badge-gemini',
  ATTACHED: 'badge',
};
const WRITE_TOOLS = new Set(['write_file', 'create_file', 'write_to_file']);
const EDIT_TOOLS = new Set(['edit_file', 'apply_patch', 'patch_file', 'replace_file_content', 'multi_replace_file_content']);
const DELETE_TOOLS = new Set(['delete_file', 'remove_file']);
const READ_TOOLS = new Set(['read_file', 'view_file', 'get_file', 'open_file', 'inspect_file']);

const mk = (tag, cls, text, props, css) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (props) for (const [k, v] of Object.entries(props)) { if (k.startsWith('aria-')) n.setAttribute(k, String(v)); else n[k] = v; }
  if (css) Object.assign(n.style, css);
  return n;
};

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

function renderGroupedRows(entries, ctx) {
  const groups = new Map();
  for (const item of entries) {
    const norm = item.filePath.replace(/\\/g, '/');
    const idx = norm.lastIndexOf('/');
    const dir = idx > 0 ? norm.slice(0, idx) : '(root)';
    if (!groups.has(dir)) groups.set(dir, []);
    groups.get(dir).push(item);
  }
  const frag = document.createDocumentFragment();
  for (const [dir, items] of groups.entries()) {
    frag.append(mk('div', 'inspector-dir-hdr', dir));
    for (const { filePath, meta } of items) {
      const btn = mk('button', 'inspector-file-row', null, { type: 'button', title: filePath });
      const base = filePath.replace(/\\/g, '/').split('/').pop() || filePath;
      btn.append(mk('span', 'mono', base, null, { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }));
      if (meta?.action) btn.append(mk('span', ACTION_BADGE[meta.action] || 'badge', meta.action));
      btn.addEventListener('click', () => openFileViewerModal(ctx, {
        filePath, diffText: meta?.diffText || '', initialTab: meta?.diffText ? 'diff' : 'file', isDeleted: meta?.action === 'DELETED',
      }));
      frag.append(btn);
    }
  }
  return frag;
}

/** Renders the Inspector Files tab scoped to This Chat by default, with a toggle for Workspace files. */
export function renderInspectorFilesTab(host, { ctx, modifiedFiles, scope = 'chat', onScopeChange }) {
  const mode = scope === 'workspace' ? 'workspace' : 'chat';
  const chatCount = modifiedFiles?.size || 0;
  const scopeBar = mk('div', 'inspector-scope-bar');
  const chatBtn = mk('button', `inspector-scope-btn${mode === 'chat' ? ' is-active' : ''}`, `This Chat (${chatCount})`, { type: 'button' });
  const wsBtn = mk('button', `inspector-scope-btn${mode === 'workspace' ? ' is-active' : ''}`, 'Workspace', { type: 'button' });
  chatBtn.addEventListener('click', () => { if (mode !== 'chat') onScopeChange?.('chat'); });
  wsBtn.addEventListener('click', () => { if (mode !== 'workspace') onScopeChange?.('workspace'); });
  scopeBar.append(chatBtn, wsBtn);

  const searchIn = mk('input', 'input mono', null, {
    type: 'search',
    placeholder: mode === 'chat' ? 'Filter chat files...' : 'Filter workspace files...',
  });
  const listBox = mk('div', null, null, null, { display: 'flex', flexDirection: 'column', gap: '4px' });
  host.replaceChildren(scopeBar, searchIn, listBox);

  const paintChatFiles = (query) => {
    const q = String(query || '').trim().toLowerCase();
    const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
    const items = [];
    for (const [filePath, meta] of (modifiedFiles?.entries?.() || [])) {
      const low = filePath.toLowerCase();
      if (!tokens.length || tokens.every((tok) => low.includes(tok))) items.push({ filePath, meta });
    }
    if (!items.length) {
      const empty = mk('div', 'muted mono', q ? 'No matching files in this chat.' : 'No files referenced or modified in this chat yet.', null, { fontSize: '11px', padding: '8px 2px', lineHeight: '1.5' });
      const browseBtn = mk('button', 'btn btn-xs', 'Browse Workspace Files →', { type: 'button' }, { alignSelf: 'flex-start', marginTop: '4px' });
      browseBtn.addEventListener('click', () => onScopeChange?.('workspace'));
      listBox.replaceChildren(empty, ...(q ? [] : [browseBtn]));
      return;
    }
    listBox.replaceChildren(renderGroupedRows(items, ctx));
  };

  let timer = null;
  const loadWorkspaceFiles = async (query) => {
    try {
      const res = await ctx.invokeIpc('workspace:searchFiles', { query, limit: 200 });
      if (!listBox.isConnected) return;
      const files = Array.isArray(res?.files) ? res.files : [];
      if (!files.length) { listBox.replaceChildren(mk('div', 'muted mono', 'No matching workspace files.', null, { fontSize: '11px', padding: '6px 0' })); return; }
      listBox.replaceChildren(renderGroupedRows(files.map((filePath) => ({ filePath, meta: modifiedFiles?.get?.(filePath) })), ctx));
    } catch (err) {
      if (listBox.isConnected) listBox.replaceChildren(mk('div', 'badge badge-danger', err instanceof Error ? err.message : String(err)));
    }
  };

  if (mode === 'chat') {
    searchIn.addEventListener('input', () => paintChatFiles(searchIn.value));
    paintChatFiles('');
  } else {
    searchIn.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => void loadWorkspaceFiles(searchIn.value.trim()), 150); });
    void loadWorkspaceFiles('');
  }
}
