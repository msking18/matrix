/** @fileoverview Rich MCP Server Registry panel: search, parameter schemas, Resources/Prompts tabs, per-tool toggles, and Test Tool Runner. */
import { openMcpServerModal } from './mcp-skill-modals.js';
import { openMcpToolRunnerModal } from './mcp-tool-runner-modal.js';

const SCOPE_BADGE = { host: 'badge-local', builtin: 'badge-openai', global: 'badge-gemini', workspace: 'badge-gold' };
const PRE_CSS = { margin: '0', padding: '8px', maxHeight: '170px', overflow: 'auto', fontSize: '10.5px', whiteSpace: 'pre-wrap', borderRadius: '6px', background: 'rgba(11, 10, 9, 0.55)', border: '1px solid rgba(247, 244, 239, 0.08)' };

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
const safeAct = async (b, ctx, fn) => {
  b.disabled = true;
  try { await fn(); } catch (err) { ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error'); if (b.isConnected !== false) b.disabled = false; }
};
const fmtPreview = (res) => typeof res === 'string' ? res : (res?.ok === false && res?.error ? `Error: ${res.error}` : (res?.text || JSON.stringify(res, null, 2)));

function getServerTools(s) {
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

function renderToolsPane(server, tools, ctx, refresh) {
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
    head.append(left, right);
    row.append(head);
    if (t.description) row.append(el('div', 'secondary', t.description, null, { fontSize: '11.5px' }));
    row.append(renderSchemaDetails(t.inputSchema));
    return row;
  });
}

function renderResourcesPane(server, ctx) {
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

function renderPromptsPane(server, ctx) {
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

/** Renders the rich MCP Server Registry panel into `host`. */
export function renderMcpRegistryPanel(host, mcpServers, ctx, onRefresh, onRescan) {
  const servers = Array.isArray(mcpServers) ? mcpServers : [], hasWs = Boolean(ctx?.state?.workspaceDir);
  const totalTools = servers.reduce((sum, s) => sum + getServerTools(s).length, 0);
  const refresh = async () => { if (ctx?.state) { ctx.state.customizations = null; ctx.state.mcpServers = null; } await onRefresh?.(true); };
  const [card, head, leftH, rightH] = [el('div', 'card view-stack'), el('div', 'card-header', null, null, { flexWrap: 'wrap', marginBottom: '4px' }), el('div', 'topbar-left', null, null, { flexWrap: 'wrap', gap: '6px' }), el('div', 'topbar-right', null, null, { gap: '6px' })];
  leftH.append(el('h3', 'card-title', 'MCP Server Registry'), el('span', 'badge mono', `${servers.length} servers`), el('span', 'badge badge-gold mono', `${totalTools} tools`));
  rightH.append(mkBtn('+ Add MCP Server', 'btn-primary', () => openMcpServerModal(ctx, null, refresh)));
  if (onRescan) rightH.append(mkBtn('Rescan Customizations', null, onRescan));
  head.append(leftH, rightH);

  const search = el('input', 'input', null, { type: 'search', placeholder: 'Filter MCP servers, tools, or descriptions...' }), listHost = el('div', 'view-stack'), expanded = ctx?.state ? (ctx.state.expandedMcpServers ??= new Set()) : new Set();
  const paint = () => {
    const q = (search.value || '').trim().toLowerCase(), cards = [];
    for (const s of servers) {
      const allTools = getServerTools(s), srvMatches = !q || `${s.serverId} ${s.transport || ''} ${s.scope || ''} ${s.command || ''} ${s.url || ''}`.toLowerCase().includes(q);
      const visibleTools = srvMatches ? allTools : allTools.filter((t) => `${t.name} ${t.description}`.toLowerCase().includes(q));
      if (q && !srvMatches && !visibleTools.length) continue;

      const isOpen = expanded.has(s.serverId), enabled = s.enabled !== false, scope = s.scope || (s.builtin ? 'builtin' : 'global'), isUserScope = scope === 'workspace' || scope === 'global';
      const isUntrusted = scope === 'workspace' && (s.untrusted === true || s.trusted === false || s.requiresTrust === true);
      const resCount = (s.resources?.length || 0) + (s.resourceTemplates?.length || 0), promptCount = s.prompts?.length || 0;
      const [row, sHead, sLeft, sRight] = [el('div', 'posture-card view-stack', null, null, { gap: '8px', minHeight: '0' }), el('div', 'card-header', null, null, { marginBottom: '0', flexWrap: 'wrap' }), el('div', 'topbar-left', null, null, { flexWrap: 'wrap', gap: '6px' }), el('div', 'topbar-right', null, null, { flexWrap: 'wrap', gap: '5px' })];
      const nameBtn = el('button', 'mono', `${isOpen ? '▾' : '▸'} ${s.serverId}`, { type: 'button', title: isOpen ? 'Click to collapse MCP server details' : 'Click to expand MCP server details' }, { background: 'none', border: 'none', padding: '0', color: 'inherit', fontWeight: '700', fontSize: 'inherit', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '4px' });
      nameBtn.setAttribute('aria-expanded', String(isOpen));
      nameBtn.addEventListener('click', () => { if (expanded.has(s.serverId)) expanded.delete(s.serverId); else expanded.add(s.serverId); paint(); });
      sLeft.append(nameBtn, el('span', 'badge mono', s.transport || 'stdio'), el('span', `badge ${SCOPE_BADGE[scope] || ''} mono`, scope), el('span', `badge ${enabled ? 'badge-openai' : 'badge-danger'} mono`, enabled ? 'Enabled' : 'Disabled'));
      if (isUntrusted) sLeft.append(el('span', 'badge badge-danger mono', 'Untrusted'));
      sLeft.append(el('span', 'badge mono', `${allTools.length} tools · ${resCount} resources · ${promptCount} prompts`));

      sRight.append(mkBtn('Inspect / Refresh', null, (b) => safeAct(b, ctx, async () => {
        const p = await ctx.invokeIpc('mcp:inspectServer', { serverId: s.serverId, trustWorkspaceServer: true });
        ctx.showToast?.(`Inspected ${s.serverId}: ${p?.tools?.length ?? p?.pinnedTools?.length ?? 0} tools${p?.error ? ` · ${p.error}` : ''}`, p?.error ? 'error' : 'info');
        await refresh();
      })));
      if (isUserScope || hasWs) {
        sRight.append(mkBtn(enabled ? 'Disable' : 'Enable', null, (b) => safeAct(b, ctx, async () => {
          if (isUserScope) await ctx.invokeIpc('mcp:upsertServer', { scope, serverId: s.serverId, transport: s.transport, mode: s.mode || 'lazy', enabled: !enabled });
          else {
            const snap = await ctx.invokeIpc('workspace:getSettings'), list = new Set(snap?.settings?.disabledMcpServers || []);
            if (enabled) list.add(s.serverId); else list.delete(s.serverId);
            await ctx.invokeIpc('workspace:updateSettings', { disabledMcpServers: [...list] });
          }
          await refresh();
        })));
      }
      sRight.append(mkBtn(isUserScope ? 'Edit' : 'Override', null, () => openMcpServerModal(ctx, s, refresh)));
      if (isUserScope) sRight.append(mkBtn('Delete', 'btn-danger', (b) => safeAct(b, ctx, async () => { await ctx.invokeIpc('mcp:deleteServer', { serverId: s.serverId, scope }); ctx.showToast?.(`Deleted MCP server ${s.serverId} (${scope})`); await refresh(); })));
      sHead.append(sLeft, sRight);

      row.append(sHead);
      if (isOpen) {
        const detail = s.transport === 'stdio' ? `${s.command || `(${scope})`} ${(s.args || []).join(' ')}${s.envKeys?.length ? ` · env: ${s.envKeys.join(', ')}` : ''}`.trim() : (s.url || `(${scope} endpoint)`);
        const [tabsBar, paneHost] = [el('div', 'subtab-bar'), el('div', 'view-stack', null, null, { gap: '6px' })], tabBtns = [];
        const setSubTab = (id) => {
          for (const [tid, btn] of tabBtns) btn.className = `subtab-btn${tid === id ? ' is-active' : ''}`;
          paneHost.replaceChildren(...(id === 'tools' ? renderToolsPane(s, visibleTools, ctx, refresh) : id === 'resources' ? renderResourcesPane(s, ctx) : renderPromptsPane(s, ctx)));
        };
        for (const [id, lbl] of [['tools', `Tools (${visibleTools.length})`], ['resources', `Resources (${resCount})`], ['prompts', `Prompts (${promptCount})`]]) {
          const btn = el('button', `subtab-btn${id === 'tools' ? ' is-active' : ''}`, lbl, { type: 'button' });
          btn.addEventListener('click', () => setSubTab(id)); tabBtns.push([id, btn]); tabsBar.append(btn);
        }
        setSubTab('tools');
        row.append(el('div', 'mono muted', detail, null, { fontSize: '11px', wordBreak: 'break-all' }), tabsBar, paneHost);
      }
      cards.push(row);
    }
    listHost.replaceChildren(...(cards.length ? cards : [el('div', 'empty-state', servers.length ? 'No matching MCP servers or tools.' : 'No MCP servers configured yet.')]));
  };
  search.addEventListener('input', paint); paint();
  card.append(head, search, listHost); host.replaceChildren(card);
}
