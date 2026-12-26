/** @fileoverview Composer attachment chips (with image thumbnails), chat attachment strip, and folder hydration helpers. */
import { fmtBytes, mk } from './harness-composer-helpers.js';
import { openImageViewerModal } from '../modals/image-viewer-modal.js';

const normFolder = (v) => String(v || '').replace(/\/+$/, '');

/** Builds a safe preview URL for an image attachment (persisted HTTP route or optimistic data URL). */
export function buildAttachmentPreviewUrl(att, workspaceId) {
  if (!att || att.kind !== 'image') return '';
  if (att.storageScope && att.storageId && att.storedFile) {
    const wsId = typeof workspaceId === 'string' && workspaceId.trim() ? workspaceId.trim() : (typeof att.workspaceId === 'string' ? att.workspaceId.trim() : '');
    const wsParam = wsId ? `&workspaceId=${encodeURIComponent(wsId)}` : '';
    return `/api/attachments?scope=${encodeURIComponent(att.storageScope)}&id=${encodeURIComponent(att.storageId)}&file=${encodeURIComponent(att.storedFile)}${wsParam}`;
  }
  if (typeof att.contentBase64 === 'string' && att.contentBase64.length > 0) {
    return `data:${att.mimeType || 'image/png'};base64,${att.contentBase64}`;
  }
  return '';
}

/** Renders removable non-inline attachments (images with thumbnails, files) into `chipRow`. */
export function renderComposerChips(chipRow, { attachments, workspaceId, onChange }) {
  const list = Array.isArray(attachments) ? attachments : [];
  const nodes = list.map((a, idx) => {
    const url = buildAttachmentPreviewUrl(a, workspaceId);
    const chip = mk('div', `composer-att-chip${url ? ' is-image' : ''}`);
    if (url) {
      const openImg = (ev) => { ev.preventDefault(); ev.stopPropagation(); openImageViewerModal(null, { src: url, title: a.name || 'image', meta: fmtBytes(a.sizeBytes ?? 0) }); };
      const thumb = mk('img', 'composer-att-thumb', null, { src: url, alt: a.name || 'image', title: 'Click to inspect full image' });
      thumb.addEventListener('click', openImg);
      chip.append(thumb);
    }
    const meta = mk('span', 'composer-att-label mono', `${a.name} (${fmtBytes(a.sizeBytes ?? 0)})`);
    if (url) { meta.style.cursor = 'pointer'; meta.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); openImageViewerModal(null, { src: url, title: a.name || 'image', meta: fmtBytes(a.sizeBytes ?? 0) }); }); }
    const rm = mk('button', 'composer-att-rm', '×', { type: 'button', title: 'Remove attachment', 'aria-label': `Remove ${a.name}` });
    rm.addEventListener('click', () => { attachments.splice(idx, 1); onChange?.(); });
    chip.append(meta, rm);
    return chip;
  });
  chipRow.style.display = nodes.length ? 'flex' : 'none';
  chipRow.replaceChildren(...nodes);
}

/** Renders persisted/live image thumbnails and attached binary/text files inside a sent user chat bubble. */
export function renderChatAttachmentStrip(entry, workspaceId) {
  const realAtts = (entry?.attachments || []).filter((a) => {
    if (!a || a.kind === 'folder') return false;
    if (a.kind === 'image') return true;
    return Boolean(a.storedFile || a.contentBase64 || a.textContent || (a.sizeBytes != null && a.sizeBytes > 0 && !a.path));
  });
  if (!realAtts.length) return null;
  const row = mk('div', 'chat-att-strip');
  for (const a of realAtts) {
    const url = buildAttachmentPreviewUrl(a, workspaceId);
    if (url) {
      const card = mk('a', 'chat-att-img-card', null, { href: url, title: `Inspect ${a.name} (${fmtBytes(a.sizeBytes ?? 0)})` });
      card.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        openImageViewerModal(null, { src: url, title: a.name || 'image', meta: fmtBytes(a.sizeBytes ?? 0) });
      });
      card.append(mk('img', 'chat-att-img', null, { src: url, alt: a.name || 'image' }), mk('span', 'chat-att-cap mono', a.name || 'image'));
      row.append(card);
    } else {
      row.append(mk('span', 'wb-chip', `${a.name}${a.sizeBytes ? ` (${fmtBytes(a.sizeBytes)})` : ''}`, null, { cursor: 'default' }));
    }
  }
  return row;
}

/** Extracts deduplicated folder paths from explicit `folders` plus persisted `kind === 'folder'` attachments. */
export function extractEntryFolders(entry) {
  const out = new Set();
  for (const d of entry?.folders || []) { const clean = normFolder(d); if (clean) out.add(clean); }
  for (const a of entry?.attachments || []) { if (a?.kind === 'folder') { const clean = normFolder(a.path || a.name); if (clean) out.add(clean); } }
  return [...out];
}

/** Maps persisted `kind === 'folder'` attachments onto `folders` (optionally stripping them from `attachments`). */
export function mapFolderAttachments(entry, stripFromAttachments = false) {
  if (!entry || typeof entry !== 'object') return entry;
  const folders = extractEntryFolders(entry);
  if (!folders.length && !stripFromAttachments) return entry;
  const attachments = stripFromAttachments && Array.isArray(entry.attachments) ? entry.attachments.filter((a) => a?.kind !== 'folder') : entry.attachments;
  return { ...entry, folders, ...(stripFromAttachments ? { attachments } : {}) };
}

/** Hydrates persisted user transcript entries so `kind === 'folder'` attachments populate `folders`. */
export function hydrateTranscriptFolders(entries) {
  return Array.isArray(entries) ? entries.map((e) => (e?.role === 'user' ? mapFolderAttachments(e, false) : e)) : [];
}
