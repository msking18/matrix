/** @fileoverview Per-turn touched-file tracker, Changed Files footer strip, and combined Review Diff modal. */
import { h } from './dom.js';
import { icon } from './icon.js';
import { fileExtColorClass } from './code-highlighter.js';
import { buildDiffPre, extractDiffRanges } from './harness-step-row.js';
import { mountModal } from './workspace-modals.js';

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
    if (!byPath.has(fp)) byPath.set(fp, { filePath: fp, edited: false, diffText: '', ranges: [] });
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
    map: byPath,
  };
}

/** Opens a combined Review Diff modal displaying diffs for all files modified in a turn. */
export function openTurnReviewDiffModal(editedFiles, onOpenFile) {
  if (!editedFiles?.length) return;
  mountModal(`Review Changes (${editedFiles.length} file${editedFiles.length === 1 ? '' : 's'})`, false, (body, close) => {
    const dlg = body.closest('.mx-dialog, .modal-dialog');
    if (dlg) dlg.classList.add('fv-modal-wide');
    const list = h('div', { className: 'review-diff-list' });
    for (const f of editedFiles) {
      const openBtn = h('button', {
        className: 'btn btn-xs btn-ghost',
        type: 'button',
        onClick: () => { close(); onOpenFile?.(f.filePath, f.diffText, { ranges: f.ranges, initialTab: 'diff' }); },
      }, 'Open File');
      const hdr = h('div', { className: 'review-diff-hdr' },
        h('span', { className: `md-file-pill ${fileExtColorClass(f.filePath)}` }, f.filePath),
        openBtn,
      );
      const sec = h('section', { className: 'review-diff-item' },
        hdr,
        f.diffText ? buildDiffPre(f.diffText) : h('div', { className: 'muted mono review-diff-empty' }, '(diff unavailable — open file to inspect)'),
      );
      list.append(sec);
    }
    const actions = h('div', { className: 'modal-actions' },
      h('button', { className: 'btn btn-primary', type: 'button', onClick: close }, 'Close'),
    );
    body.append(list, actions);
  });
}

/** Builds the compact end-of-turn Changed Files strip with clickable file pills and a Review Diff button. */
export function buildTurnSummaryBar({ editedFiles, onOpenFile }) {
  if (!editedFiles?.length) return null;
  const label = `${editedFiles.length} file${editedFiles.length === 1 ? '' : 's'} modified`;
  const chips = editedFiles.map((f) => {
    const base = f.filePath.split('/').pop() || f.filePath;
    return h('button', {
      className: `md-file-pill ${fileExtColorClass(f.filePath)}`,
      type: 'button',
      title: f.filePath,
      onClick: () => onOpenFile?.(f.filePath, f.diffText, { ranges: f.ranges, startLine: f.ranges?.[0]?.startLine, endLine: f.ranges?.[0]?.endLine }),
    }, base);
  });
  const reviewBtn = h('button', {
    className: 'btn btn-xs btn-ghost turn-review-diff-btn',
    type: 'button',
    onClick: () => openTurnReviewDiffModal(editedFiles, onOpenFile),
  }, icon('diff', { size: 16 }), 'Review Diff');
  return h('div', { className: 'turn-summary-bar' },
    h('span', { className: 'mx-meta-line turn-summary-label' }, label),
    h('div', { className: 'turn-summary-chips' }, ...chips),
    reviewBtn,
  );
}
