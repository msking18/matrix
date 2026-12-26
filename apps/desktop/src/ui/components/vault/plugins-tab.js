/** @fileoverview Plugins tab in Tools: install, Import Wizard, Permission/Integrity Review & iframe panels. */
import { h } from '../core/dom.js';
import { mxButton, mxEmptyState, mxStatus } from '../core/mx-primitives.js';

function renderImportWizard(host, pane, ctx) {
  host.replaceChildren(h('div', { className: 'mx-small' }, 'Scanning Antigravity, Claude Code, Codex & Cursor...'));
  void ctx.invokeIpc('plugins:scanExternal').then((res) => {
    const candidates = res?.candidates || [];
    const header = h('div', { className: 'mx-tool-head' },
      h('strong', null, 'Import Plugins from External Harnesses'),
      mxButton({ label: 'Close', variant: 'ghost', size: 'sm', onClick: () => host.replaceChildren() }),
    );
    if (!candidates.length) {
      host.replaceChildren(h('section', { className: 'mx-tool-card' },
        header,
        h('div', { className: 'mx-small' }, 'No external plugins found in Antigravity, Claude Code, Codex, or Cursor.'),
      ));
      return;
    }

    const selected = new Set(candidates.map((c) => c.candidateId));
    const itemChks = [];
    const allChk = h('input', {
      type: 'checkbox',
      checked: true,
      onChange: () => {
        for (const { chk, id } of itemChks) {
          chk.checked = allChk.checked;
          if (allChk.checked) selected.add(id); else selected.delete(id);
        }
      },
    });

    const rows = candidates.map((c) => {
      const chk = h('input', {
        type: 'checkbox',
        checked: true,
        onChange: () => {
          if (chk.checked) selected.add(c.candidateId); else selected.delete(c.candidateId);
          allChk.checked = selected.size === candidates.length;
        },
      });
      itemChks.push({ chk, id: c.candidateId });
      return h('label', { className: 'mx-tool-row' },
        h('div', { className: 'mx-tool-meta' },
          chk,
          h('strong', { className: 'mx-mono' }, `[${c.sourceHost}] ${c.name} — ${c.skillsCount} skill(s), ${c.rulesCount} rule(s)${c.mcpCount ? `, ${c.mcpCount} MCP (${c.mcpServerNames.join(', ')})` : ''}`),
        ),
        h('span', { className: 'mx-small' }, c.description),
        c.skippedWarnings?.length ? h('span', { className: 'mx-tag', dataset: { tone: 'warn' } }, `Skipped: ${c.skippedWarnings.join('; ')}`) : null,
      );
    });

    const mcpChk = h('input', { type: 'checkbox', checked: true });
    const goBtn = mxButton({
      label: 'Import Selected Plugins',
      variant: 'primary',
      size: 'sm',
      onClick: async () => {
        const imp = await ctx.invokeIpc('plugins:importLegacy', { candidateIds: [...selected], importMcp: mcpChk.checked });
        const items = imp?.imported || [];
        const mcpCnt = imp?.mcpImportedCount || 0;
        const warns = items.flatMap((i) => (i.skippedWarnings || []).map((w) => `${i.id}: ${w}`));
        if (ctx?.state) { ctx.state.customizations = null; ctx.state.mcpServers = null; }
        const base = `Imported ${items.length} plugin(s)${mcpCnt ? ` & ${mcpCnt} MCP server(s)` : ''}`;
        ctx?.showToast?.(warns.length ? `${base}. Skipped: ${warns.join(' | ')}` : base, warns.length ? 'warn' : undefined);
        await renderPluginsTab(pane, ctx);
      },
    });

    host.replaceChildren(h('section', { className: 'mx-tool-card' },
      header,
      h('label', { className: 'mx-inline-actions' }, allChk, h('strong', null, `Select / Deselect All (${candidates.length})`)),
      rows,
      h('label', { className: 'mx-inline-actions' }, mcpChk, h('span', { className: 'mx-small' }, 'Also import companion MCP servers (.mcp.json, secrets sealed in Vault)')),
      h('div', { className: 'mx-inline-actions' }, goBtn),
    ));
  }).catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    host.replaceChildren(h('section', { className: 'mx-tool-card' },
      h('div', { className: 'mx-tool-head' },
        h('span', { className: 'mx-tag', dataset: { tone: 'danger' } }, `Scan failed: ${msg}`),
        mxButton({ label: 'Dismiss', size: 'sm', onClick: () => host.replaceChildren() }),
      ),
    ));
  });
}

/** Renders the Matrix Plugins manager & sandboxed UI panel host into `pane`. */
export async function renderPluginsTab(pane, ctx) {
  pane.replaceChildren(h('div', { className: 'mx-small' }, 'Loading Matrix plugins...'));
  const wsId = ctx?.state?.workspaceId;
  const [listRes, panelsRes] = await Promise.allSettled([
    ctx.invokeIpc('plugins:list', wsId ? { workspaceId: wsId } : undefined),
    ctx.invokeIpc('plugins:listPanels', wsId ? { workspaceId: wsId } : undefined),
  ]);
  const plugins = listRes.status === 'fulfilled' ? listRes.value?.plugins || [] : [];
  const panels = panelsRes.status === 'fulfilled' ? panelsRes.value?.panels || [] : [];

  const wizardHost = h('div');
  const srcInput = h('input', { className: 'mx-input', type: 'text', placeholder: 'Local path, Git URL, .tar.gz/.zip, or registry://...' });
  const scopeSel = h('select', { className: 'mx-select' },
    h('option', { value: 'global' }, 'Global'),
    h('option', { value: 'workspace', disabled: !wsId }, 'Workspace'),
  );

  const bar = h('section', { className: 'mx-tool-card' },
    h('div', { className: 'mx-filter-bar' },
      srcInput,
      scopeSel,
      mxButton({
        label: 'Install Plugin',
        variant: 'primary',
        size: 'sm',
        onClick: async () => {
          try {
            await ctx.invokeIpc('plugins:install', { source: srcInput.value.trim(), scope: scopeSel.value, workspaceId: wsId });
            ctx?.showToast?.('Plugin installed (review permissions to activate)');
            await renderPluginsTab(pane, ctx);
          } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
        },
      }),
      mxButton({ label: 'Import from Harnesses...', size: 'sm', onClick: () => renderImportWizard(wizardHost, pane, ctx) }),
    ),
  );

  const pluginNodes = plugins.length ? plugins.map((p) => {
    const acts = h('div', { className: 'mx-tool-actions' });
    if (p.status !== 'ACTIVE') {
      acts.append(mxButton({
        label: p.status === 'TAMPERED' ? 'Re-Approve & Enable' : 'Approve & Enable',
        variant: 'primary',
        size: 'sm',
        onClick: async () => {
          await ctx.invokeIpc('plugins:approveEnable', { pluginKey: p.key, approvedPermissions: p.requestedPermissions, workspaceId: wsId });
          if (ctx?.state) ctx.state.customizations = null;
          await renderPluginsTab(pane, ctx);
        },
      }));
    } else {
      acts.append(mxButton({
        label: 'Disable',
        size: 'sm',
        onClick: async () => {
          await ctx.invokeIpc('plugins:disable', { pluginKey: p.key, workspaceId: wsId });
          if (ctx?.state) ctx.state.customizations = null;
          await renderPluginsTab(pane, ctx);
        },
      }));
    }
    acts.append(mxButton({
      label: 'Uninstall',
      variant: 'danger',
      size: 'sm',
      onClick: async () => {
        await ctx.invokeIpc('plugins:uninstall', { pluginKey: p.key, workspaceId: wsId });
        if (ctx?.state) ctx.state.customizations = null;
        await renderPluginsTab(pane, ctx);
      },
    }));

    const stKey = p.status === 'ACTIVE' ? 'done' : p.status === 'TAMPERED' || p.status === 'ERROR' ? 'failed' : 'needs-you';
    return h('section', { className: 'mx-tool-card' },
      h('div', { className: 'mx-tool-head' },
        h('div', { className: 'mx-tool-meta' },
          h('strong', null, p.name),
          p.id !== p.name ? h('span', { className: 'mx-tag' }, p.id) : null,
          h('span', { className: 'mx-tag' }, `v${p.version} · Tier ${p.tier} · ${p.scope}`),
          mxStatus(stKey, { text: p.status }),
        ),
        acts,
      ),
      p.description ? h('div', { className: 'mx-small' }, p.description) : null,
      h('div', { className: 'mx-meta-line' }, `Permissions: ${p.requestedPermissions.length ? p.requestedPermissions.join(', ') : '(none)'} · SHA-256: ${p.currentDigest.slice(0, 16)}...`),
      p.errorMessage ? h('span', { className: 'mx-tag', dataset: { tone: 'danger' } }, p.errorMessage) : null,
    );
  }) : [h('section', { className: 'mx-tool-card' }, mxEmptyState({
    title: 'No Matrix plugins installed',
    description: 'Install a plugin from a local path or Git URL, or import existing harness plugins.',
    actions: [mxButton({ label: 'Import from Harnesses...', size: 'sm', onClick: () => renderImportWizard(wizardHost, pane, ctx) })],
  }))];

  const panelsCard = panels.length ? h('section', { className: 'mx-tool-card' },
    h('h3', { className: 'mx-sec-title' }, 'Sandboxed Plugin UI Panels'),
    panels.map((panel) => [
      h('div', { className: 'mx-meta-line' }, `${panel.pluginId} / ${panel.title} (${panel.slot})`),
      h('iframe', { className: 'mx-plugin-frame', src: panel.panelUrl, sandbox: 'allow-scripts', title: panel.title }),
    ]),
  ) : null;

  pane.replaceChildren(h('div', { className: 'mx-tools-pane' }, bar, wizardHost, ...pluginNodes, panelsCard));
}
