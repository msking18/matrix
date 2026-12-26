/** @fileoverview Warm Obsidian CRUD & viewer modals for MCP servers and SKILL.md manifests. */
import { field, mkIn, modalActions, mountModal, runSubmit } from '../modals/workspace-modals.js';
import { renderSafeMarkdown } from '../core/markdown-renderer.js';

export { openMcpServerModal } from './mcp-server-modal.helper.js';

const SKILL_SLUG_RE = /^[a-z0-9-]+$/;

const el = (tag, cls, text, props, styles) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (styles) Object.assign(n.style, styles);
  return n;
};
const mkSel = (opts, val) => {
  const s = el('select', 'select');
  for (const [v, l] of opts) s.appendChild(el('option', null, l, { value: v }));
  if (val !== undefined) s.value = val;
  return s;
};
const toSlug = (raw) => String(raw || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
const lockWsScope = (sel, ctx) => { if (!ctx?.state?.workspaceDir) { sel.value = 'global'; const o = sel.querySelector('option[value="workspace"]'); if (o) o.disabled = true; } };

/** Derives the skill folder slug from a `SKILL.md` file path, falling back to a normalized name. */
export function deriveSkillSlug(skillPath, fallback) {
  const parts = String(skillPath || '').split(/[\\/]+/).filter(Boolean);
  const parent = parts.length >= 2 ? parts[parts.length - 2] : '';
  return SKILL_SLUG_RE.test(parent) ? parent : toSlug(fallback);
}

function parseImportedSkillMd(rawText, fileName) {
  const norm = String(rawText || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const m = norm.match(/^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n([\s\S]*))?$/);
  if (!m) return { name: fileName.replace(/\.md$/i, ''), description: '', body: norm.trim() };
  const fields = new Map();
  let cur = null;
  for (const line of (m[1] || '').split('\n')) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (kv) {
      cur = kv[1];
      let v = kv[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) { try { v = v.startsWith('"') ? JSON.parse(v) : v.slice(1, -1); } catch { v = v.slice(1, -1); } }
      fields.set(cur, /^[|>][+-]?\d*$/.test(v) ? '' : v);
    } else if (cur && /^\s+/.test(line)) fields.set(cur, [fields.get(cur), line.trim()].filter(Boolean).join(' '));
  }
  return { name: (fields.get('name') || '').trim(), description: (fields.get('description') || '').trim(), body: (m[2] || '').trim() };
}

/** Opens the View (read-only plugin/builtin) or Create/Edit SKILL.md modal inside `#modal-root`. */
export async function openSkillModal(ctx, existingSkill, onSaved) {
  let skillData = null;
  if (existingSkill?.skillPath) {
    try { skillData = await ctx.invokeIpc('skills:read', { skillPath: existingSkill.skillPath }); }
    catch (err) { ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error'); return; }
  }
  if (skillData && !skillData.editable) {
    mountModal(`Skill: ${skillData.name} (Read-Only)`, false, (body, close) => {
      const [badges, actions, closeBtn] = [el('div', 'wb-chip-row'), el('div', 'modal-actions'), el('button', 'btn btn-primary', 'Close', { type: 'button' })];
      badges.append(el('span', 'badge badge-openrouter mono', skillData.source), el('span', 'badge badge-gold mono', 'Read-Only'));
      closeBtn.addEventListener('click', close);
      actions.append(closeBtn);
      const mdBox = el('div', 'mem-md-body', null, null, { maxHeight: '55vh', overflowY: 'auto', padding: '12px 14px', borderRadius: '8px', background: 'var(--mx-panel)', border: '1px solid color-mix(in srgb, var(--mx-ink-1) 8%, transparent)' });
      mdBox.append(renderSafeMarkdown(skillData.body || '_Empty SKILL.md body._'));
      body.append(badges, el('div', 'mono muted', skillData.skillPath, null, { fontSize: '11px', wordBreak: 'break-all' }), el('div', 'secondary', skillData.description || 'No description provided.'), mdBox, actions);
    });
    return;
  }

  mountModal(skillData ? `Edit Skill: ${skillData.name}` : 'New Skill (SKILL.md)', false, (body, close) => {
    const form = el('form', 'view-stack');
    const scopeSel = mkSel([['workspace', 'Workspace (.matrix/skills)'], ['global', 'Global (~/.matrix/skills)']], skillData?.source === 'global' ? 'global' : 'workspace');
    lockWsScope(scopeSel, ctx);
    const slugIn = mkIn('text', 'input mono', { value: skillData ? deriveSkillSlug(skillData.skillPath, skillData.name) : '', required: true, placeholder: 'e.g. api-contract-audit', pattern: '^[a-z0-9-]+$' });
    const nameIn = mkIn('text', 'input', { value: skillData?.name || '', placeholder: 'Display name (optional)' });
    const descIn = mkIn('text', 'input', { value: skillData?.description || '', required: true, placeholder: 'When should agents activate this skill?' });
    const bodyIn = el('textarea', 'textarea mono', null, { rows: 7, placeholder: '## Instructions\nWrite step-by-step agent guidance...' });
    bodyIn.value = skillData?.body || '';
    const [tabs, writeBtn, previewBtn] = [el('div', 'subtab-bar skill-editor-tabs'), el('button', 'subtab-btn is-active', 'Write', { type: 'button' }), el('button', 'subtab-btn', 'Preview', { type: 'button' })];
    const previewHost = el('div', 'mem-md-body', null, null, { display: 'none', maxHeight: '240px', overflowY: 'auto', padding: '10px 12px', borderRadius: '8px', background: 'var(--mx-panel)', border: '1px solid color-mix(in srgb, var(--mx-ink-1) 8%, transparent)' });
    const setMode = (isPrev) => { writeBtn.classList.toggle('is-active', !isPrev); previewBtn.classList.toggle('is-active', isPrev); bodyIn.style.display = isPrev ? 'none' : ''; previewHost.style.display = isPrev ? '' : 'none'; if (isPrev) previewHost.replaceChildren(renderSafeMarkdown(bodyIn.value || '_Nothing to preview yet._')); };
    writeBtn.addEventListener('click', () => setMode(false)); previewBtn.addEventListener('click', () => setMode(true)); tabs.append(writeBtn, previewBtn);
    const bodyWrap = el('div', 'view-stack', null, null, { gap: '6px', minHeight: '0' }); bodyWrap.append(tabs, bodyIn, previewHost);
    const [importIn, importLbl] = [el('input', null, null, { type: 'file', accept: '.md,text/markdown' }, { display: 'none' }), el('label', 'btn btn-sm', 'Import .md')];
    importLbl.append(importIn);
    importIn.addEventListener('change', async () => {
      const file = importIn.files?.[0]; if (!file) return;
      const parsed = parseImportedSkillMd(await file.text(), file.name);
      if (parsed.name) nameIn.value = parsed.name; if (parsed.description) descIn.value = parsed.description;
      bodyIn.value = parsed.body;
      if (!slugIn.value.trim()) slugIn.value = toSlug(parsed.name || file.name.replace(/\.md$/i, ''));
      importIn.value = ''; ctx.showToast?.(`Imported ${file.name}`);
    });
    const topGrid = el('div', 'form-grid'); topGrid.append(field('Scope', scopeSel), field('Slug (^[a-z0-9-]+$)', slugIn), field('Display Name', nameIn));
    const { actions, submitBtn } = modalActions('Save Skill', close); actions.insertBefore(importLbl, actions.firstChild);

    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const [slug, description] = [slugIn.value.trim(), descIn.value.trim()];
      if (!SKILL_SLUG_RE.test(slug)) { ctx.showToast?.('Skill slug must match ^[a-z0-9-]+$.', 'error'); return; }
      if (!description) { ctx.showToast?.('Skill description is required.', 'error'); return; }
      void runSubmit(ctx, submitBtn, async () => {
        await ctx.invokeIpc('skills:upsert', { scope: scopeSel.value, slug, name: nameIn.value.trim() || slug, description, body: bodyIn.value });
        ctx.showToast?.(`Saved skill ${slug} (${scopeSel.value})`);
        await onSaved?.(); close();
      });
    });
    form.append(topGrid, field('Description', descIn), field('Markdown Body', bodyWrap), actions);
    body.append(form);
  });
}
