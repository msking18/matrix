/** @fileoverview In-app modal viewer for full workspace files and unified diffs. */
import { mountModal } from './workspace-modals.js';
import { buildDiffPre } from './harness-step-row.js';

const mk = (tag, cls, text, props) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
};

function renderLinesPane(pane, content) {
  const lines = String(content ?? '').replace(/\r\n/g, '\n').split('\n');
  const frag = document.createDocumentFragment();
  for (let i = 0; i < lines.length; i += 1) {
    const row = mk('div', 'fv-line');
    row.append(mk('span', 'fv-ln', String(i + 1)), mk('span', 'fv-code', lines[i] || ' '));
    frag.append(row);
  }
  pane.replaceChildren(frag);
}

/** Opens the in-app File & Diff viewer modal for a workspace-relative `filePath`. */
export function openFileViewerModal(ctx, opts = {}) {
  const filePath = String(opts.filePath || '').trim();
  const diffText = String(opts.diffText || '');
  if (!filePath) return;

  mountModal(`File: ${filePath}`, false, (body, close) => {
    const dlg = body.closest('.mx-dialog, .modal-dialog');
    if (dlg) {
      dlg.style.width = 'min(1040px, 94vw)';
      dlg.style.maxWidth = '94vw';
    }

    let activeTab = diffText && opts.initialTab === 'diff' ? 'diff' : 'file';
    let fileContent = '';
    let loadErr = '';
    let loaded = false;

    const toolbar = mk('div', 'fv-toolbar');
    const leftMeta = mk('div', null, null);
    Object.assign(leftMeta.style, { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', minWidth: '0' });
    const pathBadge = mk('span', 'badge badge-gold mono', filePath);
    const metaBadge = mk('span', 'badge mono', 'Loading...');
    leftMeta.append(pathBadge, metaBadge);

    const rightBtns = mk('div', null, null);
    Object.assign(rightBtns.style, { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' });

    let fileTabBtn = null;
    let diffTabBtn = null;
    const syncTabBtns = () => {
      fileTabBtn?.classList.toggle('is-active', activeTab === 'file');
      diffTabBtn?.classList.toggle('is-active', activeTab === 'diff');
    };

    if (diffText) {
      const bar = mk('div', 'subtab-bar');
      fileTabBtn = mk('button', 'subtab-btn', 'Full File', { type: 'button' });
      diffTabBtn = mk('button', 'subtab-btn', 'Diff', { type: 'button' });
      fileTabBtn.addEventListener('click', () => { activeTab = 'file'; syncTabBtns(); paint(); });
      diffTabBtn.addEventListener('click', () => { activeTab = 'diff'; syncTabBtns(); paint(); });
      bar.append(fileTabBtn, diffTabBtn);
      rightBtns.append(bar);
      syncTabBtns();
    }

    let wrapped = true;
    const wrapBtn = mk('button', 'btn btn-xs btn-ghost', 'Wrap: On', { type: 'button' });
    wrapBtn.addEventListener('click', () => {
      wrapped = !wrapped;
      wrapBtn.textContent = wrapped ? 'Wrap: On' : 'Wrap: Off';
      pane.classList.toggle('is-wrapped', wrapped);
    });
    const copyBtn = mk('button', 'btn btn-xs btn-ghost', 'Copy', { type: 'button' });
    copyBtn.addEventListener('click', async () => {
      const textToCopy = activeTab === 'diff' && diffText ? diffText : fileContent;
      try {
        await navigator.clipboard?.writeText(textToCopy);
        ctx?.showToast?.('Copied to clipboard');
      } catch {
        ctx?.showToast?.('Clipboard unavailable', 'error');
      }
    });
    rightBtns.append(wrapBtn, copyBtn);
    toolbar.append(leftMeta, rightBtns);

    const pane = mk('div', 'fv-code-pane is-wrapped');
    pane.append(mk('div', 'muted mono', 'Loading file...'));

    const paint = () => {
      if (activeTab === 'diff' && diffText) {
        if (loadErr) {
          const banner = mk('div', 'badge badge-danger', `File unreadable (${loadErr}) — showing diff`);
          banner.style.margin = '8px';
          pane.replaceChildren(banner, buildDiffPre(diffText));
        } else {
          pane.replaceChildren(buildDiffPre(diffText));
        }
        return;
      }
      if (!loaded) { pane.replaceChildren(mk('div', 'muted mono', 'Loading file...')); return; }
      if (loadErr) {
        const errBox = mk('div', 'badge badge-danger', loadErr);
        errBox.style.margin = '10px';
        pane.replaceChildren(errBox);
        return;
      }
      renderLinesPane(pane, fileContent);
    };

    const actions = mk('div', 'modal-actions');
    const closeBtn = mk('button', 'btn btn-primary', 'Close', { type: 'button' });
    closeBtn.addEventListener('click', close);
    actions.append(closeBtn);
    body.append(toolbar, pane, actions);

    void (async () => {
      try {
        const res = await ctx.invokeIpc('workspace:readFile', { filePath, ...(opts.conversationId ? { conversationId: opts.conversationId } : {}) });
        loaded = true;
        fileContent = String(res?.content ?? '');
        const lines = Number(res?.lineCount ?? 0);
        const bytes = Number(res?.sizeBytes ?? 0);
        const truncTag = res?.truncated ? ' · truncated' : '';
        metaBadge.textContent = `${lines} lines · ${bytes} B${truncTag}`;
      } catch (err) {
        loaded = true;
        loadErr = err instanceof Error ? err.message : String(err);
        metaBadge.textContent = 'Unavailable';
        if (diffText) { activeTab = 'diff'; syncTabBtns(); }
      }
      if (pane.isConnected) paint();
    })();
  });
}
