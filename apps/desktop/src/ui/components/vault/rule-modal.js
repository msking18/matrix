/** @fileoverview Warm Obsidian CRUD & viewer modal for workspace and global agent rules (.md). */
import { field, mkIn, modalActions, mountModal, runSubmit } from '../modals/workspace-modals.js';
import { renderSafeMarkdown } from '../core/markdown-renderer.js';

const RULE_SLUG_RE = /^[a-z0-9-]+$/;

const el = (tag, cls, text, props, styles) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (styles) Object.assign(n.style, styles);
  return n;
};

const toSlug = (raw) => String(raw || '').toLowerCase().replace(/\.md$/i, '').replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');

function mkSelect(options, value) {
  const sel = el('select', 'select');
  for (const [val, label] of options) sel.appendChild(el('option', null, label, { value: val }));
  if (value !== undefined) sel.value = value;
  return sel;
}

/** Opens the View (read-only) or Create/Edit `.md` Rule modal inside `#modal-root`. */
export function openRuleModal(ctx, existingRule, onSaved) {
  if (existingRule && existingRule.editable === false) {
    mountModal(`Rule: ${existingRule.sourceName} (Read-Only)`, false, (body, close) => {
      const text = existingRule.content || existingRule.preview || '_Empty rule file._';
      const lines = existingRule.lineCount ?? String(text).replace(/\r\n/g, '\n').split('\n').length;
      const [badges, actions, closeBtn] = [el('div', 'wb-chip-row'), el('div', 'modal-actions'), el('button', 'btn btn-primary', 'Close', { type: 'button' })];
      badges.append(
        el('span', 'badge badge-openrouter mono', existingRule.scope || 'PLUGIN'),
        el('span', 'badge mono', `${lines} lines`),
        el('span', 'badge badge-gold mono', 'Read-Only'),
      );
      closeBtn.addEventListener('click', close);
      actions.append(closeBtn);
      const pathText = existingRule.sourcePath || existingRule.filePath || existingRule.sourceName || '';
      const mdBox = el('div', 'mem-md-body');
      mdBox.append(renderSafeMarkdown(text));
      body.append(badges, el('div', 'mono muted', pathText, null, { fontSize: '11px', wordBreak: 'break-all' }), mdBox, actions);
    });
    return;
  }

  const isEdit = Boolean(existingRule);
  mountModal(isEdit ? `Edit Rule: ${existingRule.sourceName}` : 'New Agent Rule (.md)', false, (body, close) => {
    const form = el('form', 'view-stack');
    const hasWs = Boolean(ctx?.state?.workspaceDir);
    const defaultScope = existingRule?.scope === 'USER_GLOBAL' || !hasWs ? 'global' : 'workspace';
    const scopeSel = mkSelect([['workspace', 'Workspace (.matrix/rules)'], ['global', 'Global (~/.matrix/rules)']], defaultScope);
    if (!hasWs) {
      const wsOpt = scopeSel.querySelector('option[value="workspace"]');
      if (wsOpt) wsOpt.disabled = true;
    }
    const slugIn = mkIn('text', 'input mono', {
      value: existingRule?.slug || toSlug(existingRule?.sourceName || ''),
      required: true,
      placeholder: 'e.g. coding-standards',
      pattern: '^[a-z0-9-]+$',
    });
    if (isEdit) {
      scopeSel.disabled = true;
      slugIn.disabled = true;
    }

    const bodyIn = el('textarea', 'textarea mono', null, { rows: 9, placeholder: '# Rule Title\nWrite concise, actionable agent instructions...' });
    bodyIn.value = existingRule?.content || '';

    const [tabs, writeBtn, previewBtn] = [
      el('div', 'subtab-bar skill-editor-tabs'),
      el('button', 'subtab-btn is-active', 'Write', { type: 'button' }),
      el('button', 'subtab-btn', 'Preview', { type: 'button' }),
    ];
    const previewHost = el('div', 'mem-md-body', null, null, { display: 'none', maxHeight: '260px' });
    const setMode = (isPrev) => {
      writeBtn.classList.toggle('is-active', !isPrev);
      previewBtn.classList.toggle('is-active', isPrev);
      bodyIn.style.display = isPrev ? 'none' : '';
      previewHost.style.display = isPrev ? '' : 'none';
      if (isPrev) previewHost.replaceChildren(renderSafeMarkdown(bodyIn.value || '_Nothing to preview yet._'));
    };
    writeBtn.addEventListener('click', () => setMode(false));
    previewBtn.addEventListener('click', () => setMode(true));
    tabs.append(writeBtn, previewBtn);

    const bodyWrap = el('div', 'view-stack', null, null, { gap: '6px', minHeight: '0' });
    bodyWrap.append(tabs, bodyIn, previewHost);

    const [importIn, importLbl] = [el('input', null, null, { type: 'file', accept: '.md,text/markdown' }, { display: 'none' }), el('label', 'btn btn-sm', 'Import .md')];
    importLbl.append(importIn);
    importIn.addEventListener('change', async () => {
      const file = importIn.files?.[0];
      if (!file) return;
      bodyIn.value = await file.text();
      if (!slugIn.disabled && !slugIn.value.trim()) slugIn.value = toSlug(file.name);
      if (previewHost.style.display !== 'none') previewHost.replaceChildren(renderSafeMarkdown(bodyIn.value || '_Nothing to preview yet._'));
      importIn.value = '';
      ctx.showToast?.(`Imported ${file.name}`);
    });

    const topGrid = el('div', 'form-grid');
    topGrid.append(field('Scope', scopeSel), field('Slug (^[a-z0-9-]+$)', slugIn));
    const { actions, submitBtn } = modalActions('Save Rule', close);
    actions.insertBefore(importLbl, actions.firstChild);

    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const slug = slugIn.value.trim();
      if (!RULE_SLUG_RE.test(slug)) {
        ctx.showToast?.('Rule slug must match ^[a-z0-9-]+$.', 'error');
        return;
      }
      void runSubmit(ctx, submitBtn, async () => {
        await ctx.invokeIpc('rules:upsert', { scope: scopeSel.value, slug, content: bodyIn.value });
        ctx.showToast?.(`Saved rule ${slug} (${scopeSel.value})`);
        await onSaved?.();
        close();
      });
    });

    form.append(topGrid, field('Rule Markdown', bodyWrap), actions);
    body.append(form);
  });
}
