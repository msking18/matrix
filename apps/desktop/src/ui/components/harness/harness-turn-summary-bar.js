/** @fileoverview Per-turn touched-file tracker, Changed Files footer strip, and combined Review Diff modal. */
import { h } from '../core/dom.js';
import { icon } from '../core/icon.js';
import { fileExtColorClass } from '../core/code-highlighter.js';
import { buildDiffPre, extractDiffRanges } from './harness-step-row.js';
import { mountModal } from '../modals/workspace-modals.js';

const normPath = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();

/** Formats token/cost statistics for an assistant turn header. */
export const fmtTurnStats = (cost, tok, extra) => (extra?.inputTokens || extra?.outputTokens
  ? `In ${Number(extra.inputTokens || 0).toLocaleString()} ($${Number(extra.inputCostUsd || 0).toFixed(4)}) · Out ${Number(extra.outputTokens || 0).toLocaleString()} ($${Number(extra.outputCostUsd || 0).toFixed(4)}) · ${Number(tok || 0).toLocaleString()} tok ($${Number(cost || 0).toFixed(4)})`
  : `$${Number(cost || 0).toFixed(4)} · ${Number(tok || 0).toLocaleString()} tok`);

/** Builds a Copy button that writes text to clipboard with brief confirmation feedback. */
export function mkCopyBtn(getText, title = 'Copy message', mxButton) {
  const b = mxButton({
    label: 'Copy', iconName: 'copy', variant: 'ghost', size: 'sm', title,
    onClick: () => {
      const txt = String(getText() || '').trim();
      if (!txt) return;
      void navigator.clipboard?.writeText(txt).then(() => {
        b.replaceChildren(icon('done', { size: 16 }), 'Copied');
        setTimeout(() => { if (b.isConnected) b.replaceChildren(icon('copy', { size: 16 }), 'Copy'); }, 1400);
      });
    },
  });
  return b;
}

/** Tracks `read_file` line ranges and `tool_diff` / `editedFile` edits for a single assistant turn. */
export function createTurnFileTracker() {
  const byPath = new Map();

  const ensure = (rawPath) => {
    const fp = normPath(rawPath);
    if (!fp) return null;
    if (!byPath.has(fp)) byPath.set(fp, { filePath: fp, edited: false, inspectedImage: false, diffText: '', ranges: [] });
    return byPath.get(fp);
  };

  const addRange = (rec, startLine, endLine, kind) => {
    const s = Math.max(1, Number(startLine) || 1);
    const e = Math.max(s, Number(endLine) || s);
    if (!rec.ranges.some((r) => r.startLine === s && r.endLine === e && r.kind === kind)) {
      rec.ranges.push({ startLine: s, endLine: e, kind });
    }
  };

  return {
    recordRead(filePath, args, output) {
      const rec = ensure(filePath);
      if (!rec) return;
      const hdr = String(output || '').split('\n')[0]?.match(/^\[Lines\s+(\d+)-(\d+)\s+of\s+(\d+)/i);
      if (hdr) addRange(rec, Number(hdr[1]), Number(hdr[2]), 'read');
      else if (args?.startLine || args?.endLine) addRange(rec, Number(args.startLine) || 1, Number(args.endLine) || Number(args.startLine) || 1, 'read');
    },
    recordDiff(filePath, diffText) {
      const rec = ensure(filePath);
      if (!rec) return;
      rec.edited = true;
      const d = String(diffText || '');
      if (d) {
        rec.diffText = rec.diffText ? `${rec.diffText}\n${d}` : d;
        for (const r of extractDiffRanges(d)) addRange(rec, r.startLine, r.endLine, 'edit');
      }
    },
    recordEdited(filePath) {
      const rec = ensure(filePath);
      if (rec) rec.edited = true;
    },
    recordImage(filePath) {
      const rec = ensure(filePath);
      if (rec) rec.inspectedImage = true;
    },
    getTouch(filePath) {
      const fp = normPath(filePath);
      if (!fp) return null;
      if (byPath.has(fp)) return byPath.get(fp);
      const base = fp.split('/').pop();
      for (const rec of byPath.values()) {
        if (rec.filePath.endsWith(`/${fp}`) || (base && rec.filePath.split('/').pop() === base)) return rec;
      }
      return null;
    },
    getEditedFiles() {
      return [...byPath.values()].filter((r) => r.edited);
    },
    getInspectedImages() {
      return [...byPath.values()].filter((r) => r.inspectedImage);
    },
    map: byPath,
  };
}

/** Counts added and removed lines in a unified diff (ignoring `+++`/`---` headers). */
export function computeDiffStats(diffText) {
  let added = 0;
  let removed = 0;
  if (!diffText) return { added, removed };
  for (const ln of String(diffText).replace(/\r\n/g, '\n').split('\n')) {
    if (ln.startsWith('+') && !ln.startsWith('+++')) added += 1;
    else if (ln.startsWith('-') && !ln.startsWith('---')) removed += 1;
  }
  return { added, removed };
}

function splitFilePath(fp) {
  const norm = normPath(fp);
  const slash = norm.lastIndexOf('/');
  return slash >= 0 ? { dir: norm.slice(0, slash), base: norm.slice(slash + 1) } : { dir: '', base: norm };
}

function buildDiffStatsEl(diffText, compact = false) {
  if (!diffText) return h('span', { className: 'review-diff-stats muted' }, 'edited');
  const { added, removed } = computeDiffStats(diffText);
  if (added === 0 && removed === 0) return h('span', { className: 'review-diff-stats muted' }, compact ? '0' : '+0 / -0');
  const parts = [];
  if (added > 0 || !compact) parts.push(h('span', { className: 'review-stat-add' }, `+${added}`));
  if (removed > 0 || !compact) parts.push(h('span', { className: 'review-stat-del' }, `-${removed}`));
  return h('span', { className: 'review-diff-stats' }, ...parts);
}

/** Opens a minimalist master-detail Review Diff modal for inspecting modified files without clipping. */
export function openTurnReviewDiffModal(editedFiles, onOpenFile) {
  if (!editedFiles?.length) return;
  const isSingle = editedFiles.length === 1;
  mountModal(`Review Changes (${editedFiles.length} file${isSingle ? '' : 's'})`, false, (body, close) => {
    const dlg = body.closest('.mx-dialog, .modal-dialog');
    if (dlg) dlg.classList.add('fv-modal-wide');
    let selectedIdx = 0;
    let wrapped = false;

    const layout = h('div', { className: `review-diff-layout${isSingle ? ' is-single' : ''}` });
    const detail = h('section', { className: 'review-diff-detail' });
    const fileButtons = [];

    const renderDetail = () => {
      const f = editedFiles[selectedIdx];
      if (!f) return;
      const diffBody = h('div', { className: `review-diff-body${wrapped ? ' is-wrapped' : ''}` },
        f.diffText ? buildDiffPre(f.diffText) : h('div', { className: 'muted mono review-diff-empty' }, '(diff unavailable — open file to inspect)'),
      );
      const wrapBtn = h('button', {
        className: `btn btn-xs btn-ghost${wrapped ? ' is-active' : ''}`,
        type: 'button',
        'aria-pressed': String(wrapped),
        onClick: () => {
          wrapped = !wrapped;
          diffBody.classList.toggle('is-wrapped', wrapped);
          wrapBtn.classList.toggle('is-active', wrapped);
          wrapBtn.setAttribute('aria-pressed', String(wrapped));
        },
      }, 'Wrap');
      const openBtn = h('button', {
        className: 'btn btn-xs btn-ghost',
        type: 'button',
        onClick: () => { close(); onOpenFile?.(f.filePath, f.diffText, { ranges: f.ranges, initialTab: 'diff' }); },
      }, 'Open File');
      const hdr = h('div', { className: 'review-diff-hdr' },
        h('div', { className: 'review-diff-hdr-left' },
          h('span', { className: `md-file-pill ${fileExtColorClass(f.filePath)}`, title: f.filePath }, f.filePath),
          buildDiffStatsEl(f.diffText, false),
        ),
        h('div', { className: 'review-diff-hdr-right' }, wrapBtn, openBtn),
      );
      detail.replaceChildren(hdr, diffBody);
    };

    if (!isSingle) {
      const sidebar = h('aside', { className: 'review-diff-sidebar', role: 'listbox', 'aria-label': 'Modified files' });
      editedFiles.forEach((f, idx) => {
        const { dir, base } = splitFilePath(f.filePath);
        const top = h('div', { className: 'review-diff-file-top' },
          h('span', { className: `review-diff-file-name ${fileExtColorClass(f.filePath)}` }, base),
          buildDiffStatsEl(f.diffText, true),
        );
        const children = dir ? [top, h('span', { className: 'review-diff-file-dir', title: f.filePath }, dir)] : [top];
        const btn = h('button', {
          className: `review-diff-file-btn${idx === selectedIdx ? ' is-active' : ''}`,
          type: 'button',
          role: 'option',
          'aria-selected': String(idx === selectedIdx),
          'data-file-idx': String(idx),
          onClick: () => {
            if (selectedIdx === idx) return;
            selectedIdx = idx;
            fileButtons.forEach((b, bi) => {
              const active = bi === selectedIdx;
              b.classList.toggle('is-active', active);
              b.setAttribute('aria-selected', String(active));
            });
            renderDetail();
          },
        }, ...children);
        fileButtons.push(btn);
        sidebar.append(btn);
      });
      layout.append(sidebar);
    }

    renderDetail();
    layout.append(detail);
    const actions = h('div', { className: 'modal-actions' },
      h('button', { className: 'btn btn-primary', type: 'button', onClick: close }, 'Close'),
    );
    body.append(layout, actions);
  });
}

/** Builds the compact end-of-turn Changed Files & Inspected Images strip with clickable pills. */
export function buildTurnSummaryBar({ editedFiles, inspectedImages, onOpenFile }) {
  const edited = Array.isArray(editedFiles) ? editedFiles : [];
  const images = Array.isArray(inspectedImages) ? inspectedImages : [];
  if (!edited.length && !images.length) return null;
  const mkPill = (f) => {
    const base = f.filePath.split('/').pop() || f.filePath;
    return h('button', {
      className: `md-file-pill ${fileExtColorClass(f.filePath)}`,
      type: 'button',
      title: f.filePath,
      onClick: () => onOpenFile?.(f.filePath, f.diffText, { ranges: f.ranges, startLine: f.ranges?.[0]?.startLine, endLine: f.ranges?.[0]?.endLine }),
    }, base);
  };
  const labelParts = [];
  if (edited.length) labelParts.push(`${edited.length} file${edited.length === 1 ? '' : 's'} modified`);
  if (images.length) labelParts.push(`${images.length} image${images.length === 1 ? '' : 's'} inspected`);
  const seen = new Set();
  const chips = [...edited, ...images].filter((f) => {
    if (seen.has(f.filePath)) return false;
    seen.add(f.filePath);
    return true;
  }).map(mkPill);
  const reviewBtn = edited.length ? h('button', {
    className: 'btn btn-xs btn-ghost turn-review-diff-btn',
    type: 'button',
    onClick: () => openTurnReviewDiffModal(edited, onOpenFile),
  }, icon('diff', { size: 16 }), 'Review Diff') : null;
  return h('div', { className: 'turn-summary-bar' },
    h('span', { className: 'mx-meta-line turn-summary-label' }, labelParts.join(' · ')),
    h('div', { className: 'turn-summary-chips' }, ...chips),
    reviewBtn,
  );
}
