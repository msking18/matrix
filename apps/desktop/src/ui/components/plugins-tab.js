/** @fileoverview Plugins tab in Perspective 4: install, Import Wizard, Permission/Integrity Review & iframe panels. */
const el = (tag, cls, text, props, css) => {
  const n = Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text != null ? { textContent: String(text) } : {}, props || {});
  if (css) Object.assign(n.style, css);
  return n;
};
const TEXT_SUB = { fontSize: '12.5px', color: 'var(--text-secondary, #cbd5e1)', lineHeight: '1.4' };
const TEXT_META = { fontSize: '11.5px', color: 'var(--text-secondary, #94a3b8)' };

function renderImportWizard(host, pane, ctx) {
  host.replaceChildren(el('div', '', 'Scanning Antigravity, Claude Code, Codex & Cursor...', null, TEXT_SUB));
  void ctx.invokeIpc('plugins:scanExternal').then((res) => {
    const candidates = res?.candidates || [];
    const box = el('div', 'card', null, null, { padding: '12px', display: 'flex', flexDirection: 'column', gap: '8px', borderColor: 'var(--accent-gold, #f59e0b)' });
    const top = el('div', '', null, null, { display: 'flex', justifyContent: 'space-between', alignItems: 'center' });
    top.append(el('strong', '', 'Import Plugins from External Harnesses'), el('button', 'btn btn-sm', 'Close', { type: 'button' }));
    top.lastChild.addEventListener('click', () => host.replaceChildren());
    box.append(top);
    if (!candidates.length) {
      box.append(el('div', '', 'No external plugins found in Antigravity, Claude Code, Codex, or Cursor.', null, TEXT_SUB));
      host.replaceChildren(box);
      return;
    }
    const selected = new Set(candidates.map((c) => c.candidateId));
    const itemChks = [];
    const allRow = el('label', '', null, null, { display: 'flex', gap: '8px', alignItems: 'center', cursor: 'pointer', paddingBottom: '6px', borderBottom: '1px solid var(--border-subtle)', ...TEXT_SUB });
    const allChk = el('input', '', null, { type: 'checkbox', checked: true });
    allChk.addEventListener('change', () => {
      for (const { chk, id } of itemChks) {
        chk.checked = allChk.checked;
        if (allChk.checked) selected.add(id);
        else selected.delete(id);
      }
    });
    allRow.append(allChk, el('strong', '', `Select / Deselect All (${candidates.length})`));
    box.append(allRow);
    for (const c of candidates) {
      const row = el('label', '', null, null, { display: 'flex', gap: '8px', alignItems: 'flex-start', cursor: 'pointer', padding: '4px 0' });
      const chk = el('input', '', null, { type: 'checkbox', checked: true });
      chk.addEventListener('change', () => {
        if (chk.checked) selected.add(c.candidateId);
        else selected.delete(c.candidateId);
        allChk.checked = selected.size === candidates.length;
      });
      itemChks.push({ chk, id: c.candidateId });
      const info = el('div', '', null, null, { display: 'flex', flexDirection: 'column', gap: '2px' });
      info.append(
        el('span', 'mono', `[${c.sourceHost}] ${c.name} — ${c.skillsCount} skill(s), ${c.rulesCount} rule(s)${c.mcpCount ? `, ${c.mcpCount} MCP (${c.mcpServerNames.join(', ')})` : ''}`, null, { fontSize: '12px', color: 'var(--text-primary, #f1f5f9)' }),
        el('span', '', c.description, null, TEXT_SUB),
      );
      if (c.skippedWarnings?.length) info.append(el('span', 'mono', `Skipped: ${c.skippedWarnings.join('; ')}`, null, { fontSize: '11px', color: '#fbbf24' }));
      row.append(chk, info);
      box.append(row);
    }
    const mcpOpt = el('label', '', null, null, { display: 'flex', gap: '8px', alignItems: 'center', cursor: 'pointer', ...TEXT_SUB });
    const mcpChk = el('input', '', null, { type: 'checkbox', checked: true });
    mcpOpt.append(mcpChk, el('span', '', 'Also import companion MCP servers (.mcp.json, secrets sealed in Vault)'));
    const goBtn = el('button', 'btn btn-sm btn-primary', 'Import Selected Plugins', { type: 'button' }, { alignSelf: 'flex-start' });
    goBtn.addEventListener('click', async () => {
      const imp = await ctx.invokeIpc('plugins:importLegacy', { candidateIds: [...selected], importMcp: mcpChk.checked });
      const items = imp?.imported || [];
      const mcpCnt = imp?.mcpImportedCount || 0;
      const warns = items.flatMap((i) => (i.skippedWarnings || []).map((w) => `${i.id}: ${w}`));
      if (ctx?.state) { ctx.state.customizations = null; ctx.state.mcpServers = null; }
      const base = `Imported ${items.length} plugin(s)${mcpCnt ? ` & ${mcpCnt} MCP server(s)` : ''}`;
      ctx?.showToast?.(warns.length ? `${base}. Skipped: ${warns.join(' | ')}` : base, warns.length ? 'warn' : undefined);
      await renderPluginsTab(pane, ctx);
    });
    box.append(mcpOpt, goBtn);
    host.replaceChildren(box);
  }).catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    const errBox = el('div', 'card', null, null, { padding: '10px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderColor: '#ef4444' });
    errBox.append(el('span', 'mono', `Scan failed: ${msg} (restart Matrix if daemon was not restarted)`, null, { fontSize: '12px', color: '#fca5a5' }));
    const closeBtn = el('button', 'btn btn-sm', 'Dismiss', { type: 'button' });
    closeBtn.addEventListener('click', () => host.replaceChildren());
    errBox.append(closeBtn);
    host.replaceChildren(errBox);
  });
}

/** Renders the Matrix Plugins manager & sandboxed UI panel host into `pane`. */
export async function renderPluginsTab(pane, ctx) {
  pane.replaceChildren(el('div', '', 'Loading Matrix plugins...', null, TEXT_SUB));
  const wsId = ctx?.state?.workspaceId;
  const [listRes, panelsRes] = await Promise.allSettled([
    ctx.invokeIpc('plugins:list', wsId ? { workspaceId: wsId } : undefined),
    ctx.invokeIpc('plugins:listPanels', wsId ? { workspaceId: wsId } : undefined),
  ]);
  const plugins = listRes.status === 'fulfilled' ? listRes.value?.plugins || [] : [];
  const panels = panelsRes.status === 'fulfilled' ? panelsRes.value?.panels || [] : [];

  const root = el('div', 'view-stack', null, null, { gap: '12px' });
  const wizardHost = el('div');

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
  const importBtn = el('button', 'btn btn-sm', 'Import from Harnesses...', { type: 'button' });
  importBtn.addEventListener('click', () => renderImportWizard(wizardHost, pane, ctx));
  bar.append(srcInput, scopeSel, installBtn, importBtn);
  root.append(bar, wizardHost);

  if (!plugins.length) root.append(el('div', 'card empty-state', 'No Matrix plugins installed yet.'));
  for (const p of plugins) {
    const card = el('div', 'card', null, null, { padding: '12px', display: 'flex', flexDirection: 'column', gap: '6px' });
    const head = el('div', '', null, null, { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' });
    head.append(el('div', '', null, null, { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }), el('div', '', null, null, { display: 'flex', gap: '6px' }));
    head.firstChild.append(
      el('strong', '', p.name),
      ...(p.id !== p.name ? [el('span', 'badge mono', p.id)] : []),
      el('span', 'badge mono', `v${p.version} · Tier ${p.tier} · ${p.scope}`),
      el('span', `badge ${p.status === 'ACTIVE' ? 'badge-openai' : p.status === 'TAMPERED' || p.status === 'ERROR' ? 'badge-danger' : 'badge-gold'} mono`, p.status),
    );
    if (p.status !== 'ACTIVE') {
      const appBtn = el('button', 'btn btn-sm btn-primary', p.status === 'TAMPERED' ? 'Re-Approve & Enable' : 'Approve & Enable', { type: 'button' });
      appBtn.addEventListener('click', async () => {
        await ctx.invokeIpc('plugins:approveEnable', { pluginKey: p.key, approvedPermissions: p.requestedPermissions, workspaceId: wsId });
        if (ctx?.state) ctx.state.customizations = null;
        await renderPluginsTab(pane, ctx);
      });
      head.lastChild.append(appBtn);
    } else {
      const disBtn = el('button', 'btn btn-sm', 'Disable', { type: 'button' });
      disBtn.addEventListener('click', async () => {
        await ctx.invokeIpc('plugins:disable', { pluginKey: p.key, workspaceId: wsId });
        if (ctx?.state) ctx.state.customizations = null;
        await renderPluginsTab(pane, ctx);
      });
      head.lastChild.append(disBtn);
    }
    const rmBtn = el('button', 'btn btn-sm btn-danger', 'Uninstall', { type: 'button' });
    rmBtn.addEventListener('click', async () => {
      await ctx.invokeIpc('plugins:uninstall', { pluginKey: p.key, workspaceId: wsId });
      if (ctx?.state) ctx.state.customizations = null;
      await renderPluginsTab(pane, ctx);
    });
    head.lastChild.append(rmBtn);

    card.append(head);
    if (p.description) card.append(el('div', '', p.description, null, TEXT_SUB));
    card.append(el('div', 'mono', `Permissions: ${p.requestedPermissions.length ? p.requestedPermissions.join(', ') : '(none)'} | SHA-256: ${p.currentDigest.slice(0, 16)}...`, null, TEXT_META));
    if (p.errorMessage) card.append(el('div', 'badge badge-danger mono', p.errorMessage));
    root.append(card);
  }

  if (panels.length) {
    const pCard = el('div', 'card', null, null, { padding: '12px', display: 'flex', flexDirection: 'column', gap: '8px' });
    pCard.append(el('h3', 'section-title', 'Sandboxed Plugin UI Panels'));
    for (const panel of panels) {
      pCard.append(el('div', 'mono', `${panel.pluginId} / ${panel.title} (${panel.slot})`, null, TEXT_META));
      pCard.append(el('iframe', '', null, { src: panel.panelUrl, sandbox: 'allow-scripts', title: panel.title }, { width: '100%', height: '220px', border: '1px solid var(--border-subtle)', borderRadius: '6px', background: 'var(--bg-surface)' }));
    }
    root.append(pCard);
  }

  pane.replaceChildren(root);
}
