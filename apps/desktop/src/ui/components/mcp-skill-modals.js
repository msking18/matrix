/** @fileoverview Warm Obsidian CRUD & viewer modals for MCP servers and SKILL.md manifests. */
import { field, mkIn, modalActions, mountModal, runSubmit } from './workspace-modals.js';
import { renderSafeMarkdown } from './markdown-renderer.js';

const SERVER_ID_RE = /^[a-zA-Z0-9._/-]{2,80}$/;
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
const splitTokens = (raw) => String(raw || '').split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
const toSlug = (raw) => String(raw || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
const lockWsScope = (sel, ctx) => { if (!ctx?.state?.workspaceDir) { sel.value = 'global'; const o = sel.querySelector('option[value="workspace"]'); if (o) o.disabled = true; } };

/** Derives the skill folder slug from a `SKILL.md` file path, falling back to a normalized name. */
export function deriveSkillSlug(skillPath, fallback) {
  const parts = String(skillPath || '').split(/[\\/]+/).filter(Boolean);
  const parent = parts.length >= 2 ? parts[parts.length - 2] : '';
  return SKILL_SLUG_RE.test(parent) ? parent : toSlug(fallback);
}

function parseHeadersJson(raw) {
  const t = raw.trim();
  if (!t) return undefined;
  let obj;
  try { obj = JSON.parse(t); } catch { throw new Error('Headers must be a valid JSON object.'); }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('Headers must be a JSON object.');
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, String(v ?? '')]));
}

function parseManualTools(raw) {
  const t = raw.trim();
  if (!t) return undefined;
  if (!t.startsWith('[')) return t.split(/[,\n]+/).map((s) => s.trim()).filter(Boolean).map((name) => ({ name, description: name }));
  let arr; try { arr = JSON.parse(t); } catch { throw new Error('Manual tools must be a valid JSON array.'); }
  if (!Array.isArray(arr)) throw new Error('Manual tools JSON must be an array.');
  return arr.filter((x) => x && String(x.name || '').trim()).map((x) => {
    const schema = (x.inputSchema && typeof x.inputSchema === 'object') ? x.inputSchema : (x.parametersSchema && typeof x.parametersSchema === 'object' ? x.parametersSchema : null);
    return { name: String(x.name).trim(), description: String(x.description || x.name).trim(), ...(schema ? { parametersSchema: schema } : {}) };
  });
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

/** Opens the Add / Edit / Override MCP Server modal inside `#modal-root`. */
export function openMcpServerModal(ctx, existingServer, onSaved) {
  const isEdit = Boolean(existingServer);
  const title = isEdit ? `${existingServer.scope === 'builtin' ? 'Override Builtin' : 'Edit'} MCP Server: ${existingServer.serverId}` : 'Add MCP Server';
  mountModal(title, false, (body, close) => {
    const form = el('form', 'view-stack');
    const scopeSel = mkSel([['workspace', 'Workspace (.matrix/mcp.json)'], ['global', 'Global (~/.matrix/mcp.json)']], existingServer?.scope === 'global' ? 'global' : 'workspace');
    lockWsScope(scopeSel, ctx);
    const idIn = mkIn('text', 'input mono', { value: existingServer?.serverId || '', disabled: isEdit, required: true, placeholder: 'e.g. StitchMCP or github/custom', pattern: '^[a-zA-Z0-9._/-]{2,80}$' });
    const transportSel = mkSel([['stdio', 'stdio (Local Command)'], ['sse', 'sse (HTTP SSE)'], ['streamable-http', 'streamable-http (HTTP)']], existingServer?.transport || 'stdio');
    const modeSel = mkSel([['lazy', 'lazy (On-Demand)'], ['eager', 'eager (Always Loaded)']], existingServer?.mode || 'lazy');
    const [enabledRow, enabledCb] = [el('label', 'toggle-row'), mkIn('checkbox', null, { checked: existingServer?.enabled !== false })];
    enabledRow.append(el('span', null, 'Server Enabled'), enabledCb);

    const [cmdIn, argsIn, envIn] = [
      mkIn('text', 'input mono', { value: existingServer?.command || '', placeholder: 'e.g. npx or node' }),
      mkIn('text', 'input mono', { value: (existingServer?.args || []).join(' '), placeholder: '-y @modelcontextprotocol/server-filesystem' }),
      mkIn('text', 'input mono', { value: (existingServer?.envKeys || []).join(', '), placeholder: 'GITHUB_TOKEN, API_KEY' }),
    ];
    const [urlIn, headersIn] = [mkIn('url', 'input mono', { value: existingServer?.url || '', placeholder: 'https://mcp.example.com/mcp' }), el('textarea', 'textarea mono', null, { rows: 2, placeholder: '{"Authorization": "Bearer ..."}' })];
    const [stdioBox, httpBox] = [el('div', 'view-stack', null, null, { minHeight: '0' }), el('div', 'view-stack', null, null, { minHeight: '0' })];
    stdioBox.append(field('Command', cmdIn), field('Args (comma/space separated)', argsIn), field('Env Keys (comma/space separated)', envIn));
    httpBox.append(field('Endpoint URL', urlIn), field('Headers JSON (optional)', headersIn));
    const syncTransport = () => { const stdio = transportSel.value === 'stdio'; stdioBox.style.display = stdio ? '' : 'none'; httpBox.style.display = stdio ? 'none' : ''; };
    transportSel.addEventListener('change', syncTransport); syncTransport();

    const prefillSrc = existingServer?.manualTools?.length ? existingServer.manualTools : (existingServer?.tools?.length ? existingServer.tools : existingServer?.pinnedTools);
    const [toolsIn, topGrid] = [el('textarea', 'textarea mono', null, { rows: 3, placeholder: '[{"name":"read_doc","description":"Read document"}] or tool_a, tool_b' }), el('div', 'form-grid')];
    if (isEdit && prefillSrc?.length) toolsIn.value = JSON.stringify(prefillSrc.map((t) => ({ name: t.name, description: t.description || t.name, ...(t.inputSchema || t.parametersSchema ? { parametersSchema: t.inputSchema || t.parametersSchema } : {}) })), null, 2);
    topGrid.append(field('Scope', scopeSel), field('Server ID', idIn), field('Transport', transportSel), field('Pinning Mode', modeSel));

    const { actions, submitBtn } = modalActions('Save Server', close);
    const probeBtn = el('button', 'btn', 'Save & Test Probe', { type: 'button' });
    actions.insertBefore(probeBtn, submitBtn);

    const submitMcp = (withProbe) => {
      if (withProbe) probeBtn.disabled = true;
      void runSubmit(ctx, submitBtn, async () => {
        try {
          const serverId = isEdit ? existingServer.serverId : idIn.value.trim();
          if (!isEdit && !SERVER_ID_RE.test(serverId)) throw new Error('Server ID must match ^[a-zA-Z0-9._/-]{2,80}$.');
          const transport = transportSel.value;
          const payload = { scope: scopeSel.value, serverId, transport, mode: modeSel.value, enabled: enabledCb.checked };
          if (transport === 'stdio') Object.assign(payload, { command: cmdIn.value.trim(), args: splitTokens(argsIn.value), envKeys: splitTokens(envIn.value) });
          else { payload.url = urlIn.value.trim(); const h = parseHeadersJson(headersIn.value); if (h) payload.headers = h; }
          const manualTools = parseManualTools(toolsIn.value);
          if (manualTools !== undefined) payload.manualTools = manualTools;
          await ctx.invokeIpc('mcp:upsertServer', payload);
          if (withProbe) {
            const p = await ctx.invokeIpc('mcp:probeTools', { serverId, scope: payload.scope });
            ctx.showToast?.(`Saved ${serverId} (${p.source}): ${p.pinnedTools?.length || 0} tools pinned${p.error ? ` · ${p.error}` : ''}`, p.ok || p.pinnedTools?.length ? 'info' : 'error');
          } else ctx.showToast?.(`Saved MCP server ${serverId} (${payload.scope})`);
          await onSaved?.(); close();
        } finally { if (probeBtn.isConnected) probeBtn.disabled = false; }
      });
    };
    probeBtn.addEventListener('click', () => submitMcp(true));
    form.addEventListener('submit', (ev) => { ev.preventDefault(); submitMcp(false); });
    form.append(topGrid, enabledRow, stdioBox, httpBox, field('Manual Tool Definitions (optional)', toolsIn), actions);
    body.append(form);
  });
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
      const mdBox = el('div', 'mem-md-body', null, null, { maxHeight: '55vh', overflowY: 'auto', padding: '12px 14px', borderRadius: '8px', background: 'rgba(11, 10, 9, 0.55)', border: '1px solid rgba(247, 244, 239, 0.08)' });
      mdBox.append(renderSafeMarkdown(skillData.body || '_Empty SKILL.md body._'));
      body.append(badges, el('div', 'mono muted', skillData.skillPath, null, { fontSize: '11px', wordBreak: 'break-all' }), el('div', 'secondary', skillData.description || 'No description provided.'), mdBox, actions);
    });
    return;
  }

  mountModal(skillData ? `Edit Skill: ${skillData.name}` : 'New Skill (SKILL.md)', false, (body, close) => {
    const form = el('form', 'view-stack');
    const scopeSel = mkSel([['workspace', 'Workspace (.matrix/skills)'], ['global', 'Global (~/.gemini/config/skills)']], skillData?.source === 'global' ? 'global' : 'workspace');
    lockWsScope(scopeSel, ctx);
    const slugIn = mkIn('text', 'input mono', { value: skillData ? deriveSkillSlug(skillData.skillPath, skillData.name) : '', required: true, placeholder: 'e.g. api-contract-audit', pattern: '^[a-z0-9-]+$' });
    const nameIn = mkIn('text', 'input', { value: skillData?.name || '', placeholder: 'Display name (optional)' });
    const descIn = mkIn('text', 'input', { value: skillData?.description || '', required: true, placeholder: 'When should agents activate this skill?' });
    const bodyIn = el('textarea', 'textarea mono', null, { rows: 7, placeholder: '## Instructions\nWrite step-by-step agent guidance...' });
    bodyIn.value = skillData?.body || '';
    const [tabs, writeBtn, previewBtn] = [el('div', 'subtab-bar skill-editor-tabs'), el('button', 'subtab-btn is-active', 'Write', { type: 'button' }), el('button', 'subtab-btn', 'Preview', { type: 'button' })];
    const previewHost = el('div', 'mem-md-body', null, null, { display: 'none', maxHeight: '240px', overflowY: 'auto', padding: '10px 12px', borderRadius: '8px', background: 'rgba(11, 10, 9, 0.55)', border: '1px solid rgba(247, 244, 239, 0.08)' });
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