/**
 * @fileoverview DAG Canvas modal for discovering and importing external conversations
 * from Antigravity, Claude Code, and Codex CLI (`conversation:listExternalSources`, `conversation:importExternal`).
 */
import { addOpts, mk } from '../dag/dag-workbench-drawer.js';

const SOURCES = [['all', 'All'], ['antigravity', 'Antigravity'], ['claude-code', 'Claude Code'], ['codex', 'Codex']];
const FILE_SOURCES = SOURCES.slice(1);
const MODE_OPTIONS = [['forkable', 'Continuable Chat'], ['read-only', 'Read-Only Archive (Fork to Continue)']];
const SRC_BADGE = { antigravity: ['badge badge-gemini', 'ANTIGRAVITY'], 'claude-code': ['badge badge-anthropic', 'CLAUDE CODE'], codex: ['badge badge-openai', 'CODEX'] };
let activeClose = null;

const fmtTime = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso).slice(0, 16) : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
};

const formatImportSummary = (res) => {
  const nodes = Number(res?.nodeIds?.length ?? res?.nodesCreated ?? 0);
  const turns = Number(res?.turnCount ?? res?.turnsCreated ?? 0);
  const base = `Imported ${nodes} node${nodes === 1 ? '' : 's'}, ${turns} turn${turns === 1 ? '' : 's'}`;
  return res?.alreadyImported ? `${base} (already imported)` : base;
};

/**
 * Opens the external conversation importer modal in `#modal-root`.
 * @param {Record<string, any>} ctx Shell context (`invokeIpc`, `state`, `showToast`).
 * @param {(res: Record<string, any>) => Promise<void> | void} [onImported] Callback invoked after a successful import.
 */
export function openImportConversationsModal(ctx, onImported) {
  const root = document.getElementById('modal-root');
  if (!root) return;
  if (activeClose) activeClose();

  const bd = mk('div', 'modal-backdrop');
  const dlg = mk('div', 'modal-dialog', null, { width: 'min(720px, 100%)' }, { role: 'dialog', tabIndex: -1 });
  dlg.setAttribute('aria-modal', 'true');
  dlg.setAttribute('aria-labelledby', 'import-conv-modal-title');
  const closeBtn = mk('button', 'modal-close', '×', null, { type: 'button' });
  closeBtn.setAttribute('aria-label', 'Close');
  const head = mk('div', 'modal-head');
  head.append(mk('h3', null, 'Import External Conversations ⬇', null, { id: 'import-conv-modal-title' }), closeBtn);
  const body = mk('div', 'modal-body');
  dlg.append(head, body);
  bd.appendChild(dlg);

  const onKey = (ev) => { if (ev.key === 'Escape') close(); };
  const close = () => { window.removeEventListener('keydown', onKey); if (activeClose === close) activeClose = null; bd.remove(); };
  activeClose = close;
  closeBtn.addEventListener('click', close);
  bd.addEventListener('click', (ev) => { if (ev.target === bd) close(); });
  window.addEventListener('keydown', onKey);
  root.replaceChildren(bd);

  let activeFilter = 'all', showAllWorkspaces = !ctx?.state?.workspaceDir, cachedItems = [];
  const defMode = ctx?.state?.effectiveSettings?.importedGraphMode ?? ctx?.state?.settings?.importedGraphMode ?? 'forkable';

  const topBar = mk('div', null, null, { display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' });
  const tabBar = mk('div', 'subtab-bar');
  const tabBtns = new Map();
  for (const [id, label] of SOURCES) {
    const btn = mk('button', `subtab-btn${id === activeFilter ? ' is-active' : ''}`, label, null, { type: 'button' });
    btn.addEventListener('click', () => {
      if (activeFilter === id) return;
      activeFilter = id;
      for (const [k, b] of tabBtns) b.classList.toggle('is-active', k === id);
      void loadSources();
    });
    tabBtns.set(id, btn);
    tabBar.appendChild(btn);
  }

  const modeWrap = mk('div', null, null, { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' });
  if (ctx?.state?.workspaceDir) {
    const wsLbl = mk('label', 'muted', null, { display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '11px', cursor: 'pointer', userSelect: 'none' });
    const wsCb = mk('input', null, null, null, { type: 'checkbox', checked: showAllWorkspaces });
    wsCb.addEventListener('change', () => { showAllWorkspaces = Boolean(wsCb.checked); renderSessions(cachedItems); });
    wsLbl.append(wsCb, mk('span', null, 'Show all workspaces'));
    modeWrap.append(wsLbl);
  }
  const modeSel = addOpts(mk('select', 'select select-inline', null, { minWidth: '148px' }), MODE_OPTIONS);
  modeSel.value = defMode === 'read-only' ? 'read-only' : 'forkable';
  modeSel.setAttribute('aria-label', 'Imported conversation mode');
  modeWrap.append(mk('span', 'muted', 'Mode:', { fontSize: '11px' }), modeSel);
  topBar.append(tabBar, modeWrap);

  const feedbackEl = mk('div', 'mono', '', { display: 'none', fontSize: '11.5px', padding: '7px 10px', borderRadius: 'var(--mx-r-data)', border: '1px solid color-mix(in srgb, var(--mx-ok) 40%, transparent)', background: 'color-mix(in srgb, var(--mx-ok) 10%, transparent)', color: 'var(--mx-ok)' });
  const showFeedback = (msg, isError = false) => {
    feedbackEl.textContent = msg;
    Object.assign(feedbackEl.style, {
      display: 'block',
      borderColor: isError ? 'color-mix(in srgb, var(--mx-danger) 50%, transparent)' : 'color-mix(in srgb, var(--mx-ok) 40%, transparent)',
      background: isError ? 'color-mix(in srgb, var(--mx-danger) 12%, transparent)' : 'color-mix(in srgb, var(--mx-ok) 10%, transparent)',
      color: isError ? 'var(--mx-danger)' : 'var(--mx-ok)',
    });
  };

  const runImport = async (btn, payload) => {
    if (btn) btn.disabled = true;
    try {
      const res = await ctx.invokeIpc('conversation:importExternal', {
        mode: modeSel.value,
        ...payload,
      });
      const msg = formatImportSummary(res);
      showFeedback(msg, false);
      ctx?.showToast?.(msg);
      await onImported?.(res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showFeedback(`Import failed: ${msg}`, true);
      ctx?.showToast?.(msg, 'error');
    } finally {
      if (btn?.isConnected) btn.disabled = false;
    }
  };

  const fileRow = mk('form', null, null, { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' });
  const fileSrcSel = addOpts(mk('select', 'select select-inline', null, { minWidth: '124px' }), FILE_SOURCES);
  fileSrcSel.setAttribute('aria-label', 'Direct file source format');
  const filePathIn = mk('input', 'input mono', null, { flex: '1 1 240px', fontSize: '11.5px' }, { type: 'text', placeholder: 'Direct .jsonl transcript path (optional)...' });
  const fileBtn = mk('button', 'btn btn-sm', 'Import File', null, { type: 'submit' });
  fileRow.append(fileSrcSel, filePathIn, fileBtn);
  fileRow.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const fp = filePathIn.value.trim();
    if (!fp) { showFeedback('Enter a .jsonl transcript file path to import.', true); return; }
    void runImport(fileBtn, { source: fileSrcSel.value, filePath: fp });
  });

  const listBox = mk('div', null, null, { display: 'flex', flexDirection: 'column', gap: '8px', maxHeight: '340px', overflowY: 'auto' });

  const renderSessions = (items) => {
    listBox.replaceChildren();
    const visible = showAllWorkspaces ? items : items.filter((s) => s.matchesWorkspace);
    if (!visible.length) {
      const msg = !showAllWorkspaces && items.length > 0
        ? `No conversations match this workspace (${items.length} in other workspaces). Enable "Show all workspaces" to browse them.`
        : 'No external conversations found for this filter.';
      listBox.appendChild(mk('div', 'empty-state muted', msg));
      return;
    }
    for (const s of visible) {
      const card = mk('div', 'card', null, { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', padding: '9px 12px', background: 'var(--mx-panel)', borderColor: 'var(--mx-line-subtle)' });
      const left = mk('div', null, null, { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: '0', flex: '1 1 auto' });
      const titleRow = mk('div', null, null, { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' });
      const [bCls, bTxt] = SRC_BADGE[s.source] || ['badge', String(s.source || 'EXTERNAL').toUpperCase()];
      titleRow.append(mk('span', bCls, bTxt, { fontSize: '9.5px', padding: '1px 6px' }));
      if (s.matchesWorkspace) titleRow.append(mk('span', 'badge badge-gold', 'This Workspace', { fontSize: '9.5px', padding: '1px 6px' }));
      titleRow.append(mk('strong', null, s.title || s.externalId || 'Untitled Session', { fontSize: '12.5px', color: 'var(--mx-ink-1)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '340px' }, { title: s.title || s.externalId || '' }));

      const metaParts = [`${Number(s.turnCount || 0)} turns`];
      if (s.modelId) metaParts.push(s.modelId);
      if (s.updatedAt) metaParts.push(fmtTime(s.updatedAt));
      left.append(titleRow, mk('div', 'mono muted', metaParts.join(' · '), { fontSize: '10.5px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }));

      const impBtn = mk('button', 'btn btn-sm btn-primary', 'Import ⬇', null, { type: 'button' });
      impBtn.addEventListener('click', () => void runImport(impBtn, { source: s.source, externalId: s.externalId, filePath: s.filePath }));
      card.append(left, impBtn);
      listBox.appendChild(card);
    }
  };

  const loadSources = async () => {
    listBox.replaceChildren(mk('div', 'muted mono', 'Scanning local Antigravity, Claude Code & Codex transcripts...', { fontSize: '11px', padding: '12px 4px' }));
    try {
      const res = await ctx.invokeIpc('conversation:listExternalSources', { source: activeFilter });
      cachedItems = Array.isArray(res) ? res : (res?.sessions ?? res?.sources ?? res?.conversations ?? []);
      renderSessions(cachedItems);
    } catch (err) {
      listBox.replaceChildren(mk('div', 'empty-state muted', err instanceof Error ? err.message : String(err)));
    }
  };

  body.append(topBar, fileRow, feedbackEl, listBox);
  void loadSources();
  dlg.focus();
}
