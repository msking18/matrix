/** @fileoverview Plugins tab in Perspective 4: install, Permission & Integrity Review, and sandboxed iframe panels. */
const el = (tag, cls, text, props, css) => {
  const n = Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text != null ? { textContent: String(text) } : {}, props || {});
  if (css) Object.assign(n.style, css);
  return n;
};

/** Renders the Matrix Plugins manager & sandboxed UI panel host into `pane`. */
export async function renderPluginsTab(pane, ctx) {
  pane.replaceChildren(el('div', 'muted', 'Loading Matrix plugins...'));
  const wsId = ctx?.state?.workspaceId;
  const [listRes, panelsRes] = await Promise.allSettled([
    ctx.invokeIpc('plugins:list', wsId ? { workspaceId: wsId } : undefined),
    ctx.invokeIpc('plugins:listPanels', wsId ? { workspaceId: wsId } : undefined),
  ]);
  const plugins = listRes.status === 'fulfilled' ? listRes.value?.plugins || [] : [];
  const panels = panelsRes.status === 'fulfilled' ? panelsRes.value?.panels || [] : [];

  const root = el('div', 'view-stack', null, null, { gap: '12px' });

  // Install & Legacy Import bar
  const bar = el('div', 'card', null, null, { padding: '12px', display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' });
  const srcInput = el('input', 'input', null, { type: 'text', placeholder: 'Local path, Git URL, .tar.gz/.zip, or registry://...' }, { flex: '1', minWidth: '240px' });
  const scopeSel = el('select', 'input', null, {}, { width: '130px' });
  scopeSel.append(el('option', null, 'Global', { value: 'global' }), el('option', null, 'Workspace', { value: 'workspace', disabled: !wsId }));
  const installBtn = el('button', 'btn btn-sm btn-primary', 'Install Plugin', { type: 'button' });
  installBtn.addEventListener('click', async () => {
    try {
      await ctx.invokeIpc('plugins:install', { source: srcInput.value.trim(), scope: scopeSel.value, workspaceId: wsId });
      ctx?.showToast?.('Plugin installed (review permissions to activate)');
      await renderPluginsTab(pane, ctx);
    } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
  });
  const importBtn = el('button', 'btn btn-sm', 'Import Legacy Plugins', { type: 'button' });
  importBtn.addEventListener('click', async () => {
    const res = await ctx.invokeIpc('plugins:importLegacy');
    const items = res?.imported || [];
    const warnings = items.flatMap((i) => (i.skippedWarnings || []).map((w) => `${i.id}: ${w}`));
    const msg = warnings.length
      ? `Imported ${items.length} plugin(s). Skipped: ${warnings.join(' | ')}`
      : `Imported ${items.length} legacy plugin(s)`;
    ctx?.showToast?.(msg, warnings.length ? 'warn' : undefined);
    await renderPluginsTab(pane, ctx);
  });
  bar.append(srcInput, scopeSel, installBtn, importBtn);
  root.append(bar);

  // Installed plugins list
  if (!plugins.length) root.append(el('div', 'card empty-state', 'No Matrix plugins installed yet.'));
  for (const p of plugins) {
    const card = el('div', 'card', null, null, { padding: '12px', display: 'flex', flexDirection: 'column', gap: '8px' });
    const head = el('div', '', null, null, { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' });
    head.append(
      el('div', '', null, null, { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }),
      el('div', '', null, null, { display: 'flex', gap: '6px' }),
    );
    head.firstChild.append(
      el('strong', '', `${p.name} (${p.id})`),
      el('span', 'badge mono', `v${p.version} · Tier ${p.tier} · ${p.scope}`),
      el('span', `badge ${p.status === 'ACTIVE' ? 'badge-openai' : p.status === 'TAMPERED' || p.status === 'ERROR' ? 'badge-danger' : 'badge-gold'} mono`, p.status),
    );
    if (p.status !== 'ACTIVE') {
      const appBtn = el('button', 'btn btn-sm btn-primary', p.status === 'TAMPERED' ? 'Re-Approve & Enable' : 'Approve & Enable', { type: 'button' });
      appBtn.addEventListener('click', async () => {
        await ctx.invokeIpc('plugins:approveEnable', { pluginKey: p.key, approvedPermissions: p.requestedPermissions, workspaceId: wsId });
        await renderPluginsTab(pane, ctx);
      });
      head.lastChild.append(appBtn);
    } else {
      const disBtn = el('button', 'btn btn-sm', 'Disable', { type: 'button' });
      disBtn.addEventListener('click', async () => { await ctx.invokeIpc('plugins:disable', { pluginKey: p.key, workspaceId: wsId }); await renderPluginsTab(pane, ctx); });
      head.lastChild.append(disBtn);
    }
    const rmBtn = el('button', 'btn btn-sm btn-danger', 'Uninstall', { type: 'button' });
    rmBtn.addEventListener('click', async () => { await ctx.invokeIpc('plugins:uninstall', { pluginKey: p.key, workspaceId: wsId }); await renderPluginsTab(pane, ctx); });
    head.lastChild.append(rmBtn);

    card.append(
      head,
      el('div', 'mono muted', `Permissions: ${p.requestedPermissions.length ? p.requestedPermissions.join(', ') : '(none)'} | SHA-256: ${p.currentDigest.slice(0, 16)}...`, null, { fontSize: '11px' }),
    );
    if (p.errorMessage) card.append(el('div', 'badge badge-danger mono', p.errorMessage));
    root.append(card);
  }

  // Sandboxed UI panels
  if (panels.length) {
    const pCard = el('div', 'card', null, null, { padding: '12px', display: 'flex', flexDirection: 'column', gap: '8px' });
    pCard.append(el('h3', 'section-title', 'Sandboxed Plugin UI Panels'));
    for (const panel of panels) {
      pCard.append(el('div', 'mono muted', `${panel.pluginId} / ${panel.title} (${panel.slot})`, null, { fontSize: '11.5px' }));
      pCard.append(el('iframe', '', null, { src: panel.panelUrl, sandbox: 'allow-scripts', title: panel.title }, { width: '100%', height: '220px', border: '1px solid var(--border-subtle)', borderRadius: '6px', background: 'var(--bg-surface)' }));
    }
    root.append(pCard);
  }

  pane.replaceChildren(root);
}
