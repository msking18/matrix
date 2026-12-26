/** @fileoverview Conversation export modal: Markdown, JSON, and reproducible `benchmarks/local-eval/` snapshot. */
import { h } from '../core/dom.js';
import { icon } from '../core/icon.js';
import { mountModal } from '../modals/workspace-modals.js';

function triggerDownload(filename, content, mime) {
  if (typeof Blob === 'undefined' || typeof URL === 'undefined') return;
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: filename });
  document.body?.append?.(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Opens the Export Conversation modal for a Project DAG node or Quick Chat. */
export function openConversationExportModal(ctx, { mode = 'project', node, conv } = {}) {
  const title = mode === 'project' ? (node?.data?.label || node?.id || 'conversation') : (conv?.title || conv?.id || 'quick-chat');
  const baseSlug = String(title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'conversation-task';

  mountModal('Export Conversation', false, (body, close) => {
    const statusBox = h('div', { className: 'exp-status mx-mono', hidden: true });
    const reqBase = {
      mode,
      ...(mode === 'project' ? { nodeId: node?.id } : { conversationId: conv?.id }),
    };

    const runTextExport = async (format, mime, action) => {
      try {
        const res = await ctx.invokeIpc('conversation:export', { ...reqBase, format });
        if (action === 'copy') {
          await navigator.clipboard?.writeText(res.content || '');
          ctx?.showToast?.(`Copied ${format.toUpperCase()} (${res.totals.turns} turns)`);
        } else {
          triggerDownload(res.filename, res.content || '', mime);
          ctx?.showToast?.(`Downloaded ${res.filename}`);
        }
        statusBox.hidden = false;
        statusBox.textContent = `${res.filename} · ${res.totals.turns} turns · ${res.totals.toolCalls} tool calls · $${Number(res.totals.costUsd || 0).toFixed(4)}`;
      } catch (err) {
        ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
      }
    };

    const mdCard = h('div', { className: 'exp-card' },
      h('div', { className: 'exp-card-title' }, 'Markdown (.md)'),
      h('div', { className: 'mx-small' }, 'Readable transcript with collapsible tool calls, diffs, tokens, and costs (DLP-scrubbed).'),
      h('div', { className: 'exp-card-actions' },
        h('button', { className: 'btn btn-sm btn-primary', type: 'button', onClick: () => void runTextExport('markdown', 'text/markdown;charset=utf-8', 'download') }, icon('export', { size: 16 }), 'Download .md'),
        h('button', { className: 'btn btn-sm', type: 'button', onClick: () => void runTextExport('markdown', 'text/markdown;charset=utf-8', 'copy') }, icon('copy', { size: 16 }), 'Copy'),
      ),
    );

    const jsonCard = h('div', { className: 'exp-card' },
      h('div', { className: 'exp-card-title' }, 'Structured JSON (.json)'),
      h('div', { className: 'mx-small' }, 'Full machine-readable transcript (`matrix.conversation.v1`) including events and cost totals.'),
      h('div', { className: 'exp-card-actions' },
        h('button', { className: 'btn btn-sm btn-primary', type: 'button', onClick: () => void runTextExport('json', 'application/json;charset=utf-8', 'download') }, icon('export', { size: 16 }), 'Download .json'),
        h('button', { className: 'btn btn-sm', type: 'button', onClick: () => void runTextExport('json', 'application/json;charset=utf-8', 'copy') }, icon('copy', { size: 16 }), 'Copy'),
      ),
    );

    const slugIn = h('input', { className: 'input mono', type: 'text', value: baseSlug, placeholder: 'task-slug', title: 'Task folder slug written under benchmarks/local-eval/tasks/<slug>/' });
    const catIn = h('input', { className: 'input', type: 'text', value: 'conversation-snapshot', placeholder: 'Category', title: 'Eval task category (e.g. conversation-snapshot, bugfix)' });
    const diffSel = h('select', { className: 'select', 'aria-label': 'Difficulty', title: 'Eval task difficulty level (easy, medium, hard)' },
      h('option', { value: 'easy' }, 'easy'),
      h('option', { value: 'medium', selected: true }, 'medium'),
      h('option', { value: 'hard' }, 'hard'),
    );
    const verifyIn = h('input', { className: 'input mono', type: 'text', placeholder: 'e.g. npm test', title: 'Optional verify command (e.g. npm test) written to task.json' });

    const evalBtn = h('button', {
      className: 'btn btn-sm btn-primary',
      type: 'button',
      onClick: async () => {
        evalBtn.disabled = true;
        try {
          const res = await ctx.invokeIpc('conversation:export', {
            ...reqBase,
            format: 'eval',
            slug: slugIn.value.trim() || baseSlug,
            category: catIn.value.trim() || 'conversation-snapshot',
            difficulty: diffSel.value,
            verifyCommand: verifyIn.value.trim() || undefined,
          });
          statusBox.hidden = false;
          statusBox.textContent = `Saved eval snapshot: ${res.savedDir} (${(res.filesWritten || []).length} files)`;
          ctx?.showToast?.(`Exported eval snapshot "${res.filename}"`);
        } catch (err) {
          ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
        } finally {
          evalBtn.disabled = false;
        }
      },
    }, icon('export', { size: 16 }), 'Export Snapshot');

    const evalCard = h('div', { className: 'exp-card exp-card-wide' },
      h('div', { className: 'exp-card-title' }, 'Eval Snapshot (benchmarks/local-eval/)'),
      h('div', { className: 'mx-small' }, 'Writes task.json, snapshot.json, hidden.test.ts, and sanitized repo/ files for replay.'),
      h('div', { className: 'exp-form-grid' },
        h('label', { className: 'exp-field' }, h('span', { className: 'mx-small' }, 'Slug'), slugIn),
        h('label', { className: 'exp-field' }, h('span', { className: 'mx-small' }, 'Category'), catIn),
        h('label', { className: 'exp-field' }, h('span', { className: 'mx-small' }, 'Difficulty'), diffSel),
        h('label', { className: 'exp-field' }, h('span', { className: 'mx-small' }, 'Verify command'), verifyIn),
      ),
      h('div', { className: 'exp-card-actions' }, evalBtn),
    );

    const grid = h('div', { className: 'exp-grid' }, mdCard, jsonCard, evalCard);
    const foot = h('div', { className: 'modal-actions' },
      h('button', { className: 'btn', type: 'button', onClick: close }, 'Close'),
    );
    body.append(grid, statusBox, foot);
  });
}
