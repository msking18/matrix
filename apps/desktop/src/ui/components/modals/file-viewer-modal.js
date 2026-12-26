/** @fileoverview In-app modal viewer for workspace files, touched line sections, and unified diffs. */
import { mountModal } from './workspace-modals.js';
import { buildDiffPre } from '../harness/harness-step-row.js';
import { fileExtColorClass, highlightCodeLine } from '../core/code-highlighter.js';
import { buildImagePreviewPane } from './image-viewer-modal.js';

const mk = (tag, cls, text, props) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
};

function normalizeRanges(opts) {
  const out = [];
  if (Array.isArray(opts.ranges)) {
    for (const r of opts.ranges) {
      const s = Math.max(1, Number(r?.startLine) || 1);
      const e = Math.max(s, Number(r?.endLine) || s);
      out.push({ startLine: s, endLine: e, kind: r?.kind === 'edit' ? 'edit' : 'read' });
    }
  } else if (opts.startLine) {
    const s = Math.max(1, Number(opts.startLine) || 1);
    const e = Math.max(s, Number(opts.endLine) || s);
    out.push({ startLine: s, endLine: e, kind: opts.kind === 'edit' ? 'edit' : 'read' });
  }
  out.sort((a, b) => a.startLine - b.startLine);
  return out;
}

function renderLinesPane(pane, content, lang, ranges) {
  const lines = String(content ?? '').replace(/\r\n/g, '\n').split('\n');
  const frag = document.createDocumentFragment();
  let firstHl = null;
  for (let i = 0; i < lines.length; i += 1) {
    const ln = i + 1;
    const hit = ranges?.find((r) => ln >= r.startLine && ln <= r.endLine);
    const row = mk('div', hit ? `fv-line is-highlighted is-${hit.kind}` : 'fv-line');
    if (hit && !firstHl) firstHl = row;
    const code = mk('span', 'fv-code');
    code.append(highlightCodeLine(lines[i], lang));
    row.append(mk('span', 'fv-ln', String(ln)), code);
    frag.append(row);
  }
  pane.replaceChildren(frag);
  if (firstHl && typeof firstHl.scrollIntoView === 'function') queueMicrotask(() => firstHl.scrollIntoView({ block: 'center' }));
}

function renderSectionsPane(pane, content, lang, ranges) {
  const lines = String(content ?? '').replace(/\r\n/g, '\n').split('\n');
  const frag = document.createDocumentFragment();
  const ctxLines = 3;
  let prevEnd = 0;
  for (const r of ranges) {
    const from = Math.max(prevEnd + 1, r.startLine - ctxLines);
    const to = Math.min(lines.length, r.endLine + ctxLines);
    if (from > prevEnd + 1) {
      frag.append(mk('div', 'fv-omitted mono', `... ${from - prevEnd - 1} line(s) omitted ...`));
    }
    for (let ln = from; ln <= to; ln += 1) {
      const inRange = ln >= r.startLine && ln <= r.endLine;
      const row = mk('div', inRange ? `fv-line is-highlighted is-${r.kind}` : 'fv-line');
      const code = mk('span', 'fv-code');
      code.append(highlightCodeLine(lines[ln - 1] ?? '', lang));
      row.append(mk('span', 'fv-ln', String(ln)), code);
      frag.append(row);
    }
    prevEnd = Math.max(prevEnd, to);
  }
  if (prevEnd < lines.length) {
    frag.append(mk('div', 'fv-omitted mono', `... ${lines.length - prevEnd} line(s) omitted below ...`));
  }
  pane.replaceChildren(frag);
}

/** Opens the in-app File & Diff viewer modal for a workspace-relative `filePath`. */
export function openFileViewerModal(ctx, opts = {}) {
  const filePath = String(opts.filePath || '').trim();
  const diffText = String(opts.diffText || '');
  const ranges = normalizeRanges(opts);
  const lang = filePath.includes('.') ? filePath.split('.').pop() : undefined;
  if (!filePath) return;

  mountModal(`File: ${filePath}`, false, (body, close) => {
    const dlg = body.closest('.mx-dialog, .modal-dialog');
    if (dlg) dlg.classList.add('fv-modal-wide');

    let activeTab = diffText && opts.initialTab === 'diff'
      ? 'diff'
      : (ranges.length ? 'sections' : 'file');
    let fileContent = '';
    let imageDataUrl = '';
    let imageMime = '';
    let isRasterImage = false;
    let loadErr = '';
    let loaded = false;

    const toolbar = mk('div', 'fv-toolbar');
    const leftMeta = mk('div', 'fv-toolbar-group');
    const pathBadge = mk('span', `md-file-pill ${fileExtColorClass(filePath)}`, filePath);
    const metaBadge = mk('span', 'badge mono', 'Loading...');
    leftMeta.append(pathBadge, metaBadge);

    const rightBtns = mk('div', 'fv-toolbar-group');
    let sectionsTabBtn = null, fileTabBtn = null, diffTabBtn = null, previewTabBtn = null;
    const syncTabBtns = () => {
      sectionsTabBtn?.classList.toggle('is-active', activeTab === 'sections');
      fileTabBtn?.classList.toggle('is-active', activeTab === 'file');
      diffTabBtn?.classList.toggle('is-active', activeTab === 'diff');
      previewTabBtn?.classList.toggle('is-active', activeTab === 'preview');
    };
    const imgTabBar = mk('div', 'subtab-bar');
    imgTabBar.style.display = 'none';
    previewTabBtn = mk('button', 'subtab-btn', 'Preview', { type: 'button' });
    previewTabBtn.addEventListener('click', () => { activeTab = 'preview'; syncTabBtns(); paint(); });
    const srcTabBtn = mk('button', 'subtab-btn', 'Source', { type: 'button' });
    srcTabBtn.addEventListener('click', () => { activeTab = 'file'; syncTabBtns(); paint(); });
    imgTabBar.append(previewTabBtn, srcTabBtn);

    if (diffText || ranges.length) {
      const bar = mk('div', 'subtab-bar');
      if (ranges.length) {
        sectionsTabBtn = mk('button', 'subtab-btn', 'Touched Sections', { type: 'button' });
        sectionsTabBtn.addEventListener('click', () => { activeTab = 'sections'; syncTabBtns(); paint(); });
        bar.append(sectionsTabBtn);
      }
      fileTabBtn = mk('button', 'subtab-btn', 'Full File', { type: 'button' });
      fileTabBtn.addEventListener('click', () => { activeTab = 'file'; syncTabBtns(); paint(); });
      bar.append(fileTabBtn);
      if (diffText) {
        diffTabBtn = mk('button', 'subtab-btn', 'Diff', { type: 'button' });
        diffTabBtn.addEventListener('click', () => { activeTab = 'diff'; syncTabBtns(); paint(); });
        bar.append(diffTabBtn);
      }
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
      try { await navigator.clipboard?.writeText(textToCopy); ctx?.showToast?.('Copied to clipboard'); }
      catch { ctx?.showToast?.('Clipboard unavailable', 'error'); }
    });
    rightBtns.append(imgTabBar, wrapBtn, copyBtn);
    toolbar.append(leftMeta, rightBtns);

    const pane = mk('div', 'fv-code-pane is-wrapped');
    pane.append(mk('div', 'muted mono', 'Loading file...'));

    const isDeletedFile = () => Boolean(opts.isDeleted) || /file not found|enoent|no such file/i.test(loadErr || '');
    const paint = () => {
      if (activeTab === 'diff' && diffText) {
        const banner = loadErr
          ? (isDeletedFile()
            ? mk('div', 'badge fv-err-banner', 'File was deleted — showing last recorded diff')
            : mk('div', 'badge badge-danger fv-err-banner', `File unreadable (${loadErr}) - showing diff`))
          : null;
        pane.replaceChildren(...(banner ? [banner, buildDiffPre(diffText)] : [buildDiffPre(diffText)]));
        return;
      }
      if (!loaded) { pane.replaceChildren(mk('div', 'muted mono', 'Loading file...')); return; }
      if (loadErr) {
        pane.replaceChildren(isDeletedFile()
          ? mk('div', 'muted mono fv-err-banner', 'File was deleted and no longer exists on disk.')
          : mk('div', 'badge badge-danger fv-err-banner', loadErr));
        return;
      }
      if (activeTab === 'preview' && imageDataUrl) {
        const pv = buildImagePreviewPane({
          src: imageDataUrl,
          alt: filePath,
          onDims: (w, h) => { metaBadge.textContent = `${w} × ${h} px${imageMime ? ` · ${imageMime}` : ''}`; },
        });
        wrapBtn.style.display = 'none';
        pane.replaceChildren(pv.controls, pv.stage);
        return;
      }
      wrapBtn.style.display = '';
      if (activeTab === 'sections' && ranges.length) renderSectionsPane(pane, fileContent, lang, ranges);
      else renderLinesPane(pane, fileContent, lang, ranges);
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
        if (res?.isImage && res?.imageDataUrl) {
          imageDataUrl = String(res.imageDataUrl);
          imageMime = String(res.mimeType || 'image');
          isRasterImage = !fileContent;
          activeTab = 'preview';
          if (!isRasterImage) imgTabBar.style.display = '';
          syncTabBtns();
          metaBadge.textContent = `${imageMime} · ${Number(res?.sizeBytes ?? 0)} B`;
        } else {
          const lines = Number(res?.lineCount ?? 0), bytes = Number(res?.sizeBytes ?? 0);
          metaBadge.textContent = `${lines} lines · ${bytes} B${res?.truncated ? ' · truncated' : ''}`;
        }
      } catch (err) {
        loaded = true;
        loadErr = err instanceof Error ? err.message : String(err);
        metaBadge.textContent = isDeletedFile() ? 'Deleted' : 'Unavailable';
        if (diffText) { activeTab = 'diff'; syncTabBtns(); }
      }
      if (pane.isConnected) paint();
    })();
  });
}
