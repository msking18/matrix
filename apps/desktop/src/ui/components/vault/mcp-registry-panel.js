/** @fileoverview Rich MCP Server Registry panel: live health, Import Wizard, Vault Secrets, schemas, and Test Tool Runner. */
import { h } from '../core/dom.js';
import { mxButton, mxEmptyState, mxTabs } from '../core/mx-primitives.js';
import { openMcpServerModal } from './mcp-skill-modals.js';
import { openMcpImportWizardModal } from './mcp-import-wizard-modal.js';
import { openMcpVaultSecretsModal } from './mcp-vault-secrets-modal.js';
import { attachServerDiagnosticsControls, renderRegistryBanners } from './mcp-registry-banners.helper.js';
import { getServerTools, renderPromptsPane, renderResourcesPane, renderToolsPane } from './mcp-registry-panes.helper.js';

const safeAct = async (b, ctx, fn) => {
  if (b) b.disabled = true;
  try {
    await fn();
  } catch (err) {
    ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error');
    if (b && b.isConnected !== false) b.disabled = false;
  }
};

/** Renders the rich MCP Server Registry panel into `host`. */
export function renderMcpRegistryPanel(host, mcpServers, ctx, onRefresh, onRescan) {
  const servers = Array.isArray(mcpServers) ? mcpServers : [];
  const hasWs = Boolean(ctx?.state?.workspaceDir);
  const totalTools = servers.reduce((sum, s) => sum + getServerTools(s).length, 0);
  const refresh = async () => {
    if (ctx?.state) { ctx.state.customizations = null; ctx.state.mcpServers = null; }
    await onRefresh?.(true);
  };

  const diagMap = new Map(Object.entries(ctx?.state?.mcpDiagnostics || {}));
  let trustState = ctx?.state?.workspaceTrust || null;
  let hasPlaintext = Boolean(ctx?.state?.mcpHasPlaintext || ctx?.state?.customizations?.hasPlaintext || servers.some((s) => s?.hasPlaintextSecrets || s?.hasPlaintext));

  const bannerHost = h('div', { className: 'mx-tools-pane' });
  const search = h('input', { className: 'mx-input', type: 'search', placeholder: 'Filter MCP servers, tools, or descriptions...' });
  const listHost = h('div', { className: 'mx-tools-pane' });
  const expanded = ctx?.state ? (ctx.state.expandedMcpServers ??= new Set()) : new Set();

  const paint = () => {
    renderRegistryBanners(bannerHost, {
      servers, hasWs, trustState, hasPlaintext, ctx, refresh,
      onTrustChanged: (next) => { trustState = next; if (ctx?.state) ctx.state.workspaceTrust = next; },
      onMigrated: (stillPlain) => { hasPlaintext = stillPlain; if (ctx?.state) ctx.state.mcpHasPlaintext = stillPlain; },
    });

    const q = (search.value || '').trim().toLowerCase();
    const cards = [];
    for (const s of servers) {
      const allTools = getServerTools(s);
      const srvMatches = !q || `${s.serverId} ${s.transport || ''} ${s.scope || ''} ${s.command || ''} ${s.url || ''}`.toLowerCase().includes(q);
      const visibleTools = srvMatches ? allTools : allTools.filter((t) => `${t.name} ${t.description}`.toLowerCase().includes(q));
      if (q && !srvMatches && !visibleTools.length) continue;

      const isOpen = expanded.has(s.serverId);
      const enabled = s.enabled !== false;
      const scope = s.scope === 'workspace' ? 'workspace' : 'global';
      const isUntrusted = scope === 'workspace' && (s.untrusted === true || s.trusted === false || s.requiresTrust === true);
      const resCount = (s.resources?.length || 0) + (s.resourceTemplates?.length || 0);
      const promptCount = s.prompts?.length || 0;

      const nameBtn = h('button', {
        className: 'mx-btn mx-btn--ghost mx-btn--sm mx-mono',
        type: 'button',
        'aria-expanded': String(isOpen),
        title: isOpen ? 'Collapse MCP server details' : 'Expand MCP server details',
        textContent: `${isOpen ? '▾' : '▸'} ${s.serverId}`,
        onClick: () => { if (expanded.has(s.serverId)) expanded.delete(s.serverId); else expanded.add(s.serverId); paint(); },
      });
      nameBtn.title = isOpen ? 'Collapse MCP server details' : 'Expand MCP server details';

      const sLeft = h('div', { className: 'mx-tool-meta' },
        nameBtn,
        h('span', { className: 'mx-tag' }, s.transport || 'stdio'),
        h('span', { className: 'mx-tag', dataset: { tone: scope === 'workspace' ? 'warn' : undefined } }, scope),
        h('span', { className: 'mx-tag', dataset: { tone: enabled ? 'ok' : 'danger' } }, enabled ? 'Enabled' : 'Disabled'),
        isUntrusted ? h('span', { className: 'mx-tag', dataset: { tone: 'danger' } }, 'Untrusted') : null,
        h('span', { className: 'mx-tag' }, `${allTools.length} tools · ${resCount} resources · ${promptCount} prompts`),
      );

      const inspectBtn = mxButton({
        label: 'Inspect / Refresh',
        size: 'sm',
        onClick: () => safeAct(inspectBtn, ctx, async () => {
          const p = await ctx.invokeIpc('mcp:inspectServer', { serverId: s.serverId, trustWorkspaceServer: true });
          ctx.showToast?.(`Inspected ${s.serverId}: ${p?.tools?.length ?? p?.pinnedTools?.length ?? 0} tools${p?.error ? ` · ${p.error}` : ''}`, p?.error ? 'error' : 'info');
          await refresh();
        }),
      });
      const toggleBtn = mxButton({
        label: enabled ? 'Disable' : 'Enable',
        size: 'sm',
        onClick: () => safeAct(toggleBtn, ctx, async () => {
          await ctx.invokeIpc('mcp:upsertServer', { scope, serverId: s.serverId, transport: s.transport, mode: s.mode || 'lazy', enabled: !enabled });
          await refresh();
        }),
      });
      const sRight = h('div', { className: 'mx-tool-actions' }, inspectBtn, toggleBtn);

      attachServerDiagnosticsControls({
        s, sLeft, sRight, diagMap, ctx, safeAct, refresh,
        onDiagUpdated: (id, rec) => { diagMap.set(id, rec); if (ctx?.state) ctx.state.mcpDiagnostics = Object.fromEntries(diagMap); paint(); },
      });

      const delBtn = mxButton({
        label: 'Delete',
        variant: 'danger',
        size: 'sm',
        onClick: () => safeAct(delBtn, ctx, async () => {
          await ctx.invokeIpc('mcp:deleteServer', { serverId: s.serverId, scope });
          ctx.showToast?.(`Deleted MCP server ${s.serverId} (${scope})`);
          await refresh();
        }),
      });
      sRight.append(
        mxButton({ label: 'Edit', size: 'sm', onClick: () => openMcpServerModal(ctx, s, refresh) }),
        delBtn,
      );

      const row = h('div', { className: 'mx-tool-row' }, h('div', { className: 'mx-tool-head' }, sLeft, sRight));
      if (isOpen) {
        const detail = s.transport === 'stdio'
          ? `${s.command || `(${scope})`} ${(s.args || []).join(' ')}${s.envKeys?.length ? ` · env: ${s.envKeys.join(', ')}` : ''}`.trim()
          : (s.url || `(${scope} endpoint)`);
        const paneHost = h('div', { className: 'mx-tools-pane' });
        const setSubTab = (id) => {
          const items = id === 'tools' ? renderToolsPane(s, visibleTools, ctx, refresh) : id === 'resources' ? renderResourcesPane(s, ctx, safeAct) : renderPromptsPane(s, ctx, safeAct);
          paneHost.replaceChildren(...items);
        };
        const tabsBar = mxTabs({
          value: 'tools',
          items: [['tools', 'Tools', visibleTools.length], ['resources', 'Resources', resCount], ['prompts', 'Prompts', promptCount]],
          onChange: setSubTab,
        });
        setSubTab('tools');
        row.append(h('div', { className: 'mx-meta-line' }, detail), tabsBar, paneHost);
      }
      cards.push(row);
    }

    listHost.replaceChildren(...(cards.length ? cards : [mxEmptyState({
      title: servers.length ? 'No matching MCP servers' : 'No MCP servers configured',
      description: servers.length ? 'Try adjusting your search query.' : 'Add an MCP server or import existing configurations.',
      actions: servers.length ? [] : [mxButton({ label: 'Add MCP Server', iconName: 'add', variant: 'primary', onClick: () => openMcpServerModal(ctx, null, refresh) })],
    })]));
  };

  const card = h('section', { className: 'mx-tool-card' },
    h('div', { className: 'mx-tool-head' },
      h('div', { className: 'mx-tool-meta' },
        h('h2', { className: 'mx-sec-title' }, 'MCP Server Registry'),
        h('span', { className: 'mx-tag' }, `${servers.length} servers`),
        h('span', { className: 'mx-tag' }, `${totalTools} tools`),
      ),
      h('div', { className: 'mx-tool-actions' },
        mxButton({ label: 'Add MCP Server', iconName: 'add', variant: 'primary', size: 'sm', onClick: () => openMcpServerModal(ctx, null, refresh) }),
        mxButton({ label: 'Import Wizard', size: 'sm', onClick: () => openMcpImportWizardModal(ctx, refresh) }),
        mxButton({ label: 'Vault Secrets', size: 'sm', onClick: () => openMcpVaultSecretsModal(ctx, refresh) }),
        onRescan ? mxButton({ label: 'Rescan Customizations', size: 'sm', onClick: onRescan }) : null,
      ),
    ),
    bannerHost,
    search,
    listHost,
  );

  search.addEventListener('input', paint);
  paint();
  host.replaceChildren(card);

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
