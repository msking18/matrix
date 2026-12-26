/** @fileoverview Reusable interactive in-app image lightbox viewer modal (Fit/100%/Zoom/Copy). */
import { mountModal } from './workspace-modals.js';

const mk = (tag, cls, text, props) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
};

/** Builds a zoomable image preview pane with Fit / 100% / +/- controls and live pixel dimensions. */
export function buildImagePreviewPane({ src, alt = 'Image preview', onDims } = {}) {
  let zoom = 1;
  let fitMode = true;
  let natW = 0;
  let natH = 0;

  const controls = mk('div', 'fv-toolbar-group');
  const fitBtn = mk('button', 'btn btn-xs btn-ghost is-active', 'Fit', { type: 'button' });
  const pctBtn = mk('button', 'btn btn-xs btn-ghost mono', '100%', { type: 'button', title: 'Reset to actual 100% pixels' });
  const minusBtn = mk('button', 'btn btn-xs btn-ghost', '−', { type: 'button', title: 'Zoom out' });
  const plusBtn = mk('button', 'btn btn-xs btn-ghost', '+', { type: 'button', title: 'Zoom in' });
  const zoomLbl = mk('span', 'badge mono', 'Fit');
  controls.append(fitBtn, minusBtn, zoomLbl, plusBtn, pctBtn);

  const stage = mk('div', 'img-viewer-stage');
  const img = mk('img', 'img-viewer-img is-fit', null, { src: String(src || ''), alt: String(alt || 'Image preview') });
  stage.append(img);

  const sync = () => {
    fitBtn.classList.toggle('is-active', fitMode);
    img.classList.toggle('is-fit', fitMode);
    if (fitMode) {
      img.style.width = '';
      img.style.maxWidth = '100%';
      img.style.maxHeight = '100%';
      zoomLbl.textContent = 'Fit';
    } else {
      img.style.maxWidth = 'none';
      img.style.maxHeight = 'none';
      img.style.width = natW ? `${Math.round(natW * zoom)}px` : `${Math.round(zoom * 100)}%`;
      zoomLbl.textContent = `${Math.round(zoom * 100)}%`;
    }
  };
  const setZoom = (next) => {
    fitMode = false;
    zoom = Math.max(0.25, Math.min(4, Number(next.toFixed(2))));
    sync();
  };

  img.addEventListener('load', () => {
    natW = img.naturalWidth || 0;
    natH = img.naturalHeight || 0;
    onDims?.(natW, natH);
    if (!fitMode) sync();
  });
  img.addEventListener('click', () => { if (fitMode) setZoom(1); else { fitMode = true; sync(); } });
  fitBtn.addEventListener('click', () => { fitMode = true; sync(); });
  pctBtn.addEventListener('click', () => setZoom(1));
  minusBtn.addEventListener('click', () => setZoom((fitMode ? 1 : zoom) - 0.25));
  plusBtn.addEventListener('click', () => setZoom((fitMode ? 1 : zoom) + 0.25));
  stage.addEventListener('wheel', (ev) => {
    if (!ev.ctrlKey && !ev.metaKey) return;
    ev.preventDefault();
    setZoom((fitMode ? 1 : zoom) + (ev.deltaY < 0 ? 0.25 : -0.25));
  }, { passive: false });

  sync();
  return { stage, controls, img, setZoom, setFit: () => { fitMode = true; sync(); } };
}

/** Opens the in-app image lightbox modal for a `data:` URL, `/api/attachments` URL, or remote image URL. */
export function openImageViewerModal(ctx, opts = {}) {
  const src = String(opts.src || '').trim();
  if (!src) return;
  const title = String(opts.title || 'Image Preview').trim();
  const extraMeta = String(opts.meta || '').trim();
  const copyValue = String(opts.filePath || (src.startsWith('data:') ? title : src));

  mountModal(`Image: ${title}`, false, (body, close) => {
    const dlg = body.closest('.mx-dialog, .modal-dialog');
    if (dlg) dlg.classList.add('fv-modal-wide');

    const toolbar = mk('div', 'fv-toolbar');
    const leftMeta = mk('div', 'fv-toolbar-group');
    const titleBadge = mk('span', 'badge mono', title);
    const metaBadge = mk('span', 'badge mono', extraMeta || 'Loading...');
    leftMeta.append(titleBadge, metaBadge);

    const preview = buildImagePreviewPane({
      src,
      alt: title,
      onDims: (w, h) => {
        const parts = [];
        if (w && h) parts.push(`${w} × ${h} px`);
        if (extraMeta) parts.push(extraMeta);
        metaBadge.textContent = parts.join(' · ') || 'Loaded';
      },
    });

    const copyBtn = mk('button', 'btn btn-xs btn-ghost', opts.filePath ? 'Copy Path' : 'Copy Label', { type: 'button' });
    copyBtn.addEventListener('click', async () => {
      try { await navigator.clipboard?.writeText(copyValue); ctx?.showToast?.('Copied to clipboard'); }
      catch { ctx?.showToast?.('Clipboard unavailable', 'error'); }
    });
    preview.controls.append(copyBtn);
    toolbar.append(leftMeta, preview.controls);

    const actions = mk('div', 'modal-actions');
    const closeBtn = mk('button', 'btn btn-primary', 'Close', { type: 'button' });
    closeBtn.addEventListener('click', close);
    actions.append(closeBtn);
    body.append(toolbar, preview.stage, actions);
  });
}
