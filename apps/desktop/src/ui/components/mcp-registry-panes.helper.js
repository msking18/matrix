/** @fileoverview MCP Registry detail tabs: Tools (schemas + per-tool toggle), Resources, and Prompts panes. */
import { openMcpToolRunnerModal } from './mcp-tool-runner-modal.js';

const PRE_CSS = { margin: '0', padding: '8px', maxHeight: '170px', overflow: 'auto', fontSize: '10.5px', whiteSpace: 'pre-wrap', borderRadius: '6px', background: 'var(--mx-panel)', border: '1px solid color-mix(in srgb, var(--mx-ink-1) 8%, transparent)' };

const el = (tag, cls, text, props, styles) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (styles) Object.assign(n.style, styles);
  return n;
};
const mkBtn = (label, cls, onClick) => {
  const b = el('button', `btn btn-sm ${cls || ''}`.trim(), label, { type: 'button' });
  b.addEventListener('click', () => { void onClick(b); });
  return b;
};
const fmtPreview = (res) => typeof res === 'string' ? res : (res?.ok === false && res?.error ? `Error: ${res.error}` : (res?.text || JSON.stringify(res, null, 2)));

/** Merges pinned and discovered tools for `server` with effective enabled flags. */
export function getServerTools(s) {
  const map = new Map(), disabled = new Set(Array.isArray(s?.disabledTools) ? s.disabledTools : []);
  for (const src of [s?.pinnedTools, s?.tools]) {
    for (const t of Array.isArray(src) ? src : []) {
      if (!t?.name) continue;
      const p = map.get(t.name) || {};
      map.set(t.name, {
        ...p, ...t, description: t.description || p.description || '',
        inputSchema: t.inputSchema || t.parametersSchema || p.inputSchema || { type: 'object', properties: {} },
        annotations: t.annotations || p.annotations || null, pinnedHash: t.pinnedHash || p.pinnedHash || '',
        enabled: t.enabled !== false && p.enabled !== false && !disabled.has(t.name),
      });
    }
  }
  return [...map.values()];
}

function renderSchemaDetails(schema) {
  const props = schema?.properties && typeof schema.properties === 'object' ? schema.properties : {};
  const req = new Set(Array.isArray(schema?.required) ? schema.required : []), keys = Object.keys(props);
  const det = el('details', null, null, null, { marginTop: '4px' });
  det.append(el('summary', 'mono muted', `Input Parameter Schema (${keys.length} params)`, null, { cursor: 'pointer', fontSize: '11px' }));
  const box = el('div', 'view-stack', null, null, { gap: '4px', marginTop: '6px' });
  for (const name of keys) {
    const p = props[name] || {}, row = el('div', 'wb-chip-row', null, null, { fontSize: '11px', alignItems: 'center' });
    row.append(el('strong', 'mono', name), el('span', 'badge mono', Array.isArray(p.type) ? p.type.join('|') : (p.type || 'any')));
    if (req.has(name)) row.append(el('span', 'badge badge-gold mono', 'required'));
    if (p.description) row.append(el('span', 'secondary', p.description));
    box.append(row);
  }
  box.append(el('pre', 'mono', JSON.stringify(schema || { type: 'object', properties: {} }, null, 2), null, PRE_CSS));
  det.append(box);
  return det;
}

/** Renders the Tools subtab rows with annotations, SHA-256 pin, schema details, and Test Runner button. */
export function renderToolsPane(server, tools, ctx, refresh) {
  if (!tools.length) return [el('div', 'muted', 'No tools discovered or pinned yet. Click Inspect / Refresh.')];
  return tools.map((t) => {
    const ann = t.annotations || {}, row = el('div', 'posture-card view-stack', null, null, { gap: '4px', padding: '8px 10px', minHeight: '0' });
    const [head, left, right] = [el('div', 'card-header', null, null, { marginBottom: '0', flexWrap: 'wrap', gap: '6px' }), el('div', 'topbar-left', null, null, { flexWrap: 'wrap', gap: '6px' }), el('div', 'topbar-right')];
    const toggleLbl = el('label', 'topbar-left', null, null, { gap: '4px', cursor: 'pointer', fontSize: '11px' });
    const toggleCb = el('input', null, null, { type: 'checkbox', checked: t.enabled !== false });
    toggleCb.setAttribute('aria-label', `Toggle tool ${t.name}`);
    toggleCb.addEventListener('change', async () => {
      toggleCb.disabled = true;
      try {
        await ctx.invokeIpc('mcp:setToolEnabled', { serverId: server.serverId, toolName: t.name, enabled: Boolean(toggleCb.checked) });
        ctx.showToast?.(`${t.name} ${toggleCb.checked ? 'enabled' : 'disabled'}`);
        await refresh();
      } catch (err) {
        toggleCb.checked = !toggleCb.checked; toggleCb.disabled = false;
        ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error');
      }
    });
    toggleLbl.append(toggleCb, el('span', 'muted mono', t.enabled !== false ? 'ON' : 'OFF'));
    left.append(toggleLbl, el('strong', 'mono', t.name));
    if (ann.readOnlyHint === true) left.append(el('span', 'badge badge-openai mono', 'READ-ONLY'));
    if (ann.destructiveHint === true) left.append(el('span', 'badge badge-danger mono', 'DESTRUCTIVE'));
    if (ann.idempotentHint === true) left.append(el('span', 'badge badge-gemini mono', 'IDEMPOTENT'));
    if (t.pinnedHash) left.append(el('span', 'badge mono muted', `sha256:${String(t.pinnedHash).slice(0, 10)}`));
    right.append(mkBtn('Test ▶', 'btn-primary', () => openMcpToolRunnerModal(ctx, server, t, refresh)));
    head.append(left, right); row.append(head);
    if (t.description) row.append(el('div', 'secondary', t.description, null, { fontSize: '11.5px' }));
    row.append(renderSchemaDetails(t.inputSchema));
    return row;
  });
}

/** Renders the Resources & Resource Templates subtab rows with Read preview. */
export function renderResourcesPane(server, ctx, safeAct) {
  const list = [...(server.resources || []), ...(server.resourceTemplates || [])];
  if (!list.length) return [el('div', 'muted', 'No resources or resource templates exposed by this server.')];
  return list.map((r) => {
    const uri = r.uri || r.uriTemplate || '', row = el('div', 'posture-card view-stack', null, null, { gap: '6px', padding: '8px 10px', minHeight: '0' });
    const [head, left, preview] = [el('div', 'card-header', null, null, { marginBottom: '0', flexWrap: 'wrap', gap: '6px' }), el('div', 'topbar-left', null, null, { flexWrap: 'wrap', gap: '6px' }), el('div')];
    left.append(el('strong', 'mono', uri || r.name || 'resource'));
    if (r.mimeType) left.append(el('span', 'badge mono', r.mimeType));
    if (r.uriTemplate && !r.uri) left.append(el('span', 'badge badge-gold mono', 'template'));
    head.append(left, mkBtn('Read', null, (b) => safeAct(b, ctx, async () => {
      preview.replaceChildren(el('pre', 'mono', fmtPreview(await ctx.invokeIpc('mcp:readResource', { serverId: server.serverId, uri })), null, PRE_CSS));
      if (b.isConnected !== false) b.disabled = false;
    })));
    row.append(head, ...(r.description ? [el('div', 'secondary', r.description, null, { fontSize: '11.5px' })] : []), preview);
    return row;
  });
}

/** Renders the Prompts subtab rows with Preview action. */
export function renderPromptsPane(server, ctx, safeAct) {
  const prompts = server.prompts || [];
  if (!prompts.length) return [el('div', 'muted', 'No prompt templates exposed by this server.')];
  return prompts.map((p) => {
    const row = el('div', 'posture-card view-stack', null, null, { gap: '6px', padding: '8px 10px', minHeight: '0' });
    const [head, left, preview] = [el('div', 'card-header', null, null, { marginBottom: '0', flexWrap: 'wrap', gap: '6px' }), el('div', 'topbar-left', null, null, { flexWrap: 'wrap', gap: '6px' }), el('div')];
    left.append(el('strong', 'mono', p.name), ...(p.arguments || []).filter((x) => x?.required).map((a) => el('span', 'badge badge-gold mono', `req:${a.name}`)));
    head.append(left, mkBtn('Preview', null, (b) => safeAct(b, ctx, async () => {
      preview.replaceChildren(el('pre', 'mono', fmtPreview(await ctx.invokeIpc('mcp:getPrompt', { serverId: server.serverId, name: p.name, arguments: {} })), null, PRE_CSS));
      if (b.isConnected !== false) b.disabled = false;
    })));
    row.append(head, ...(p.description ? [el('div', 'secondary', p.description, null, { fontSize: '11.5px' })] : []), preview);
    return row;
  });
}
