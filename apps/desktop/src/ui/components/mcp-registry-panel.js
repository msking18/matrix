/** @fileoverview Rich MCP Server Registry panel: live health, Import Wizard, Vault Secrets, schemas, and Test Tool Runner. */
import { openMcpServerModal } from './mcp-skill-modals.js';
import { openMcpImportWizardModal } from './mcp-import-wizard-modal.js';
import { openMcpVaultSecretsModal } from './mcp-vault-secrets-modal.js';
import { attachServerDiagnosticsControls, renderRegistryBanners } from './mcp-registry-banners.helper.js';
import { getServerTools, renderPromptsPane, renderResourcesPane, renderToolsPane } from './mcp-registry-panes.helper.js';

const SCOPE_BADGE = { global: 'badge-gemini', workspace: 'badge-gold' };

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

/** Renders the rich MCP Server Registry panel into `host`. */
export function renderMcpRegistryPanel(host, mcpServers, ctx, onRefresh, onRescan) {
  const servers = Array.isArray(mcpServers) ? mcpServers : [], hasWs = Boolean(ctx?.state?.workspaceDir);
  const totalTools = servers.reduce((sum, s) => sum + getServerTools(s).length, 0);
  const refresh = async () => { if (ctx?.state) { ctx.state.customizations = null; ctx.state.mcpServers = null; } await onRefresh?.(true); };
  const [card, head, leftH, rightH] = [el('div', 'card view-stack'), el('div', 'card-header', null, null, { flexWrap: 'wrap', marginBottom: '4px' }), el('div', 'topbar-left', null, null, { flexWrap: 'wrap', gap: '6px' }), el('div', 'topbar-right', null, null, { flexWrap: 'wrap', gap: '6px' })];
  leftH.append(el('h3', 'card-title', 'MCP Server Registry'), el('span', 'badge mono', `${servers.length} servers`), el('span', 'badge badge-gold mono', `${totalTools} tools`));
  rightH.append(
    mkBtn('+ Add MCP Server', 'btn-primary', () => openMcpServerModal(ctx, null, refresh)),
    mkBtn('Import Wizard', null, () => openMcpImportWizardModal(ctx, refresh)),
    mkBtn('Vault Secrets', null, () => openMcpVaultSecretsModal(ctx, refresh)),
  );
  if (onRescan) rightH.append(mkBtn('Rescan Customizations', null, onRescan));
  head.append(leftH, rightH);

  const diagMap = new Map(Object.entries(ctx?.state?.mcpDiagnostics || {}));
  let trustState = ctx?.state?.workspaceTrust || null;
  let hasPlaintext = Boolean(ctx?.state?.mcpHasPlaintext || ctx?.state?.customizations?.hasPlaintext || servers.some((s) => s?.hasPlaintextSecrets || s?.hasPlaintext));
  const [bannerHost, search, listHost] = [el('div', 'view-stack', null, null, { gap: '6px' }), el('input', 'input', null, { type: 'search', placeholder: 'Filter MCP servers, tools, or descriptions...' }), el('div', 'view-stack')];
  const expanded = ctx?.state ? (ctx.state.expandedMcpServers ??= new Set()) : new Set();

  const paint = () => {
    renderRegistryBanners(bannerHost, {
      servers, hasWs, trustState, hasPlaintext, ctx, refresh,
      onTrustChanged: (next) => { trustState = next; if (ctx?.state) ctx.state.workspaceTrust = next; },
      onMigrated: (stillPlain) => { hasPlaintext = stillPlain; if (ctx?.state) ctx.state.mcpHasPlaintext = stillPlain; },
    });
    const q = (search.value || '').trim().toLowerCase(), cards = [];
    for (const s of servers) {
      const allTools = getServerTools(s), srvMatches = !q || `${s.serverId} ${s.transport || ''} ${s.scope || ''} ${s.command || ''} ${s.url || ''}`.toLowerCase().includes(q);
      const visibleTools = srvMatches ? allTools : allTools.filter((t) => `${t.name} ${t.description}`.toLowerCase().includes(q));
      if (q && !srvMatches && !visibleTools.length) continue;

      const isOpen = expanded.has(s.serverId), enabled = s.enabled !== false, scope = s.scope === 'workspace' ? 'workspace' : 'global';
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
      sRight.append(mkBtn(enabled ? 'Disable' : 'Enable', null, (b) => safeAct(b, ctx, async () => {
        await ctx.invokeIpc('mcp:upsertServer', { scope, serverId: s.serverId, transport: s.transport, mode: s.mode || 'lazy', enabled: !enabled });
        await refresh();
      })));
      attachServerDiagnosticsControls({
        s, sLeft, sRight, diagMap, ctx, safeAct, refresh,
        onDiagUpdated: (id, rec) => { diagMap.set(id, rec); if (ctx?.state) ctx.state.mcpDiagnostics = Object.fromEntries(diagMap); paint(); },
      });
      sRight.append(mkBtn('Edit', null, () => openMcpServerModal(ctx, s, refresh)));
      sRight.append(mkBtn('Delete', 'btn-danger', (b) => safeAct(b, ctx, async () => { await ctx.invokeIpc('mcp:deleteServer', { serverId: s.serverId, scope }); ctx.showToast?.(`Deleted MCP server ${s.serverId} (${scope})`); await refresh(); })));
      sHead.append(sLeft, sRight); row.append(sHead);
      if (isOpen) {
        const detail = s.transport === 'stdio' ? `${s.command || `(${scope})`} ${(s.args || []).join(' ')}${s.envKeys?.length ? ` · env: ${s.envKeys.join(', ')}` : ''}`.trim() : (s.url || `(${scope} endpoint)`);
        const [tabsBar, paneHost] = [el('div', 'subtab-bar'), el('div', 'view-stack', null, null, { gap: '6px' })], tabBtns = [];
        const setSubTab = (id) => {
          for (const [tid, btn] of tabBtns) btn.className = `subtab-btn${tid === id ? ' is-active' : ''}`;
          paneHost.replaceChildren(...(id === 'tools' ? renderToolsPane(s, visibleTools, ctx, refresh) : id === 'resources' ? renderResourcesPane(s, ctx, safeAct) : renderPromptsPane(s, ctx, safeAct)));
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
  card.append(head, bannerHost, search, listHost); host.replaceChildren(card);
  if (typeof ctx?.invokeIpc === 'function') {
    void Promise.all([
      ctx.invokeIpc('mcp:getDiagnostics').catch(() => null),
      hasWs ? ctx.invokeIpc('workspace:getTrust').catch(() => null) : Promise.resolve(null),
    ]).then(([dRes, tRes]) => {
      let dirty = false;
      if (Array.isArray(dRes?.diagnostics)) {
        for (const d of dRes.diagnostics) if (d?.serverId) diagMap.set(d.serverId, d);
        if (ctx?.state) ctx.state.mcpDiagnostics = Object.fromEntries(diagMap);
        dirty = true;
      }
      if (tRes && typeof tRes.trusted === 'boolean') {
        trustState = tRes;
        if (ctx?.state) ctx.state.workspaceTrust = tRes;
        dirty = true;
      }
      if (dirty && (host.firstElementChild === card || host.firstChild === card || host.rendered === card)) paint();
    });
  }
}
