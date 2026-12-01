/** @fileoverview Dual-Scope (.ag-memory-mcp Project + Global) Explorer & Anti-Loop Dead-Ends Manager. */
import { mountModal } from './workspace-modals.js';
import { renderSafeMarkdown, stripMarkdownPreview } from './markdown-renderer.js';
import { renderProjectMemoryGroups } from './memory-project-groups.js';

const SCOPES = [['all', 'All'], ['project', 'Project'], ['global', 'Global']];
const CATEGORIES = ['all', 'architecture', 'decision', 'session', 'note', 'pattern', 'dead_end'];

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
const previewText = (s) => stripMarkdownPreview(s, 140);
const matchesQuery = (fields, q) => {
  const tokens = String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return true;
  const hay = fields.flatMap((f) => (Array.isArray(f) ? f : [f || ''])).join('\n').toLowerCase();
  return tokens.every((t) => hay.includes(t));
};

function openMemoryReaderModal(node) {
  mountModal(node.title || 'Memory Node', false, (body, close) => {
    const badges = el('div', 'wb-chip-row');
    badges.append(
      el('span', `badge ${node._scope === 'global' ? 'badge-gemini' : 'badge-gold'} mono`, node._scope === 'global' ? '[GLOBAL]' : '[PROJECT]'),
      el('span', 'badge badge-openai mono', node.category || 'note'),
    );
    if (node.techStack) badges.append(el('span', 'badge badge-openrouter mono', node.techStack));
    if (node.updatedAt) badges.append(el('span', 'badge mono', String(node.updatedAt).slice(0, 19).replace('T', ' ')));
    body.append(badges);
    const metaLines = [];
    if (node.id) metaLines.push(`ID: ${node.id}${node.slug ? ` (${node.slug})` : ''}`);
    if (node.sourceProject) metaLines.push(`Source Project: ${node.sourceProject}`);
    if (node.tags?.length) metaLines.push(`Tags: ${node.tags.join(', ')}`);
    if (node.files?.length) metaLines.push(`Files: ${node.files.join(', ')}`);
    if (metaLines.length) body.append(el('div', 'mono muted', metaLines.join('\n'), null, { fontSize: '11px', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }));
    const mdBody = el('div', 'mem-md-body', null, null, {
      maxHeight: '58vh', overflowY: 'auto', padding: '12px 14px', borderRadius: '8px',
      background: 'rgba(11, 10, 9, 0.55)', border: '1px solid rgba(247, 244, 239, 0.08)',
    });
    mdBody.append(renderSafeMarkdown(node.summary || '_No summary text recorded._'));
    body.append(mdBody);
    const actions = el('div', 'modal-actions');
    const closeBtn = el('button', 'btn btn-primary', 'Close', { type: 'button' });
    closeBtn.addEventListener('click', close);
    actions.append(closeBtn);
    body.append(actions);
  });
}

function buildMemoryCard(node) {
  const card = el('div', 'posture-card view-stack', null, { role: 'button', tabIndex: 0 }, { gap: '6px', minHeight: '0', cursor: 'pointer' });
  const [head, left] = [el('div', 'card-header', null, null, { marginBottom: '0', flexWrap: 'wrap' }), el('div', 'topbar-left', null, null, { flexWrap: 'wrap' })];
  const isGlobal = node._scope === 'global';
  left.append(
    el('span', `badge ${isGlobal ? 'badge-gemini' : 'badge-gold'} mono`, isGlobal ? '[GLOBAL]' : '[PROJECT]'),
    el('span', 'badge badge-openai mono', node.category || 'note'),
    el('strong', null, node.title || node.id || 'Untitled'),
  );
  const tagText = node.tags?.length ? node.tags.slice(0, 4).join(', ') : (node.techStack || node.id || '');
  head.append(left, tagText ? el('span', 'badge mono', tagText) : el('span'));
  card.append(head, el('div', 'secondary', previewText(node.summary)));
  const meta = [node.files?.length ? `Files: ${node.files.join(', ')}` : '', node.techStack ? `Stack: ${node.techStack}` : '', node.sourceProject ? `From: ${node.sourceProject}` : ''].filter(Boolean).join(' · ');
  if (meta) card.append(el('div', 'mono muted', meta, null, { fontSize: '11px' }));
  card.addEventListener('click', () => openMemoryReaderModal(node));
  card.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); openMemoryReaderModal(node); } });
  return card;
}

/**
 * Renders the Dual-Scope Memory Explorer (Project + Global `.ag-memory-mcp`) and Dead-Ends Manager.
 * @param {HTMLElement} host Target host container.
 * @param {{ invokeIpc: Function, state?: Record<string, any>, showToast?: Function }} ctx Shell IPC context.
 * @param {Function} [onRescan] Optional callback invoked when user clicks Rescan Customizations.
 * @returns {Promise<void>}
 */
export async function renderMemoryInspector(host, ctx, onRescan) {
  let [scope, category, query, timer, reqSeq] = ['all', 'all', '', null, 0];
  const reopenedMap = new Map();

  const [memCard, memHead, memLeft, memRight, toolbar, scopeBar, catSel, searchIn, listHost] = [
    el('div', 'card view-stack'), el('div', 'card-header', null, null, { flexWrap: 'wrap', marginBottom: '4px' }),
    el('div', 'topbar-left', null, null, { flexWrap: 'wrap' }), el('div', 'topbar-right'),
    el('div', 'topbar-left', null, null, { flexWrap: 'wrap', gap: '8px' }), el('div', 'protocol-pills'),
    el('select', 'select select-inline'), el('input', 'input', null, { type: 'search', placeholder: 'Search project & global memory by title, summary, tags, files, or stack...' }, { flex: '1 1 220px', minWidth: '180px' }),
    el('div', 'view-stack'),
  ];
  const [projBadge, globBadge, countBadge] = [el('span', 'badge mono', 'Project: ...'), el('span', 'badge mono', 'Global: ...'), el('span', 'badge mono', '0 nodes')];
  memLeft.append(el('h3', 'card-title', 'Dual-Scope Memory Explorer (.ag-memory-mcp)'), projBadge, globBadge, countBadge);
  if (onRescan) memRight.append(mkBtn('Rescan Customizations', null, async () => { await onRescan(); }));
  memHead.append(memLeft, memRight);

  for (const c of CATEGORIES) catSel.append(el('option', null, c === 'all' ? 'Category: All' : c, { value: c }));
  for (const [val, lbl] of SCOPES) {
    const p = el('button', `protocol-pill${val === scope ? ' is-active' : ''}`, lbl, { type: 'button' });
    p.addEventListener('click', () => {
      scope = val;
      for (const b of scopeBar.children) b.classList.toggle('is-active', b === p);
      void load();
    });
    scopeBar.append(p);
  }
  toolbar.append(scopeBar, catSel, searchIn);
  memCard.append(memHead, toolbar, listHost);

  const [deCard, deHead, deLeft, deCountBadge, deHost] = [el('div', 'card view-stack'), el('div', 'card-header'), el('div', 'topbar-left'), el('span', 'badge mono', '0 records'), el('div', 'view-stack')];
  deLeft.append(el('h3', 'card-title', 'Dead-Ends Manager (Anti-Loop)'), deCountBadge);
  deHead.append(deLeft);
  deCard.append(deHead, deHost);
  host.replaceChildren(memCard, deCard);

  const renderDeadEnds = (deadEnds) => {
    const catalogDeMap = new Map((ctx?.state?.customizations?.memory?.deadEnds || []).map((d) => [d.id, d]));
    const merged = deadEnds.map((de) => reopenedMap.get(de.id) || (catalogDeMap.get(de.id)?.status === 'REOPENED' ? catalogDeMap.get(de.id) : de));
    deCountBadge.textContent = `${merged.length} records`;
    if (!merged.length) { deHost.replaceChildren(el('div', 'empty-state', 'No anti-loop dead-ends recorded.')); return; }
    deHost.replaceChildren(...merged.map((de) => {
      const row = el('div', 'posture-card view-stack', null, null, { gap: '6px', minHeight: '0' });
      const [rh, rl] = [el('div', 'card-header', null, null, { marginBottom: '0', flexWrap: 'wrap' }), el('div', 'topbar-left', null, null, { flexWrap: 'wrap' })];
      rl.append(el('span', `badge ${de.status === 'ACTIVE' ? 'badge-danger' : 'badge-openai'} mono`, de.status || 'ACTIVE'), el('strong', null, de.errorPattern), el('span', 'badge badge-gold mono', de.kind || 'error_loop'));
      if (de._projectName) rl.append(el('span', 'badge mono', de._projectName));
      rh.append(rl);
      if (de.status === 'ACTIVE') {
        rh.append(mkBtn('Reopen Dead-End', 'btn-primary', async (b) => {
          b.disabled = true;
          try {
            const res = await ctx.invokeIpc('memory:reopenDeadEnd', { deadEndId: de.id, reason: 'Reopened from Matrix Control Plane' });
            if (res?.reopened) reopenedMap.set(de.id, res.deadEnd || { ...de, status: 'REOPENED' });
            ctx.showToast?.(res?.reopened ? `Reopened dead-end: ${de.errorPattern}` : 'Dead-end record not found', res?.reopened ? 'info' : 'error');
            if (ctx?.state) ctx.state.customizations = await ctx.invokeIpc('customizations:getCatalog').catch(() => ctx.state.customizations);
            await load();
          } catch (err) { ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error'); if (b.isConnected) b.disabled = false; }
        }));
      }
      const mkDeMd = (lbl, txt) => { const b = el('div', 'mem-md-body', null, null, { fontSize: '12px' }); b.append(el('div', 'mono muted', lbl, null, { fontSize: '10.5px', marginBottom: '2px' }), renderSafeMarkdown(txt || '—')); return b; };
      row.append(rh, mkDeMd('Attempted', de.attemptedSolution), mkDeMd('Root Cause', de.rootCause));
      if (de.files?.length) row.append(el('div', 'mono muted', `Files: ${de.files.join(', ')}`, null, { fontSize: '11px' }));
      return row;
    }));
  };

  async function load() {
    const seq = ++reqSeq;
    try {
      const res = await ctx.invokeIpc('memory:searchAll', { scope, category, query: query || undefined, limit: 80 });
      if (seq !== reqSeq) return;
      const fallbackMem = ctx?.state?.customizations?.memory;
      let groups = Array.isArray(res.projectGroups) ? res.projectGroups : [];
      if (!groups.length && !res.projectInitialized && fallbackMem?.architectureNodes?.length) {
        const nodes = fallbackMem.architectureNodes.filter((n) => (category === 'all' || n.category === category) && matchesQuery([n.title, n.summary, n.tags, n.files, n.slug], query));
        groups = [{ workspaceDir: ctx?.state?.workspaceDir || '', workspaceName: ctx?.state?.workspaceName || 'Workspace', isActive: Boolean(ctx?.state?.workspaceDir), initialized: false, nodes, deadEnds: fallbackMem.deadEnds || [] }];
      }
      const hasAnyInit = groups.some((g) => g.initialized);
      projBadge.className = `badge ${hasAnyInit ? 'badge-openai' : groups.length ? 'badge-gold' : ''} mono`;
      projBadge.textContent = !ctx?.state?.workspaceDir && !groups.length ? 'No Project Open' : `${groups.filter((g) => g.initialized).length}/${groups.length} projects`;
      globBadge.className = `badge ${res.globalAvailable ? 'badge-gemini' : ''} mono`;
      globBadge.textContent = res.globalAvailable ? 'Global: Connected' : 'Global: Unavailable';

      const globalNodes = (res.globalNodes || []).map((n) => ({ ...n, _scope: 'global' }));
      const projCount = groups.reduce((s, g) => s + (g.nodes?.length || 0), 0);
      countBadge.textContent = `${projCount + globalNodes.length} nodes`;

      const sections = [];
      if (scope !== 'global') sections.push(el('div', 'mem-section-hdr', 'Project Memory · Grouped by Workspace'), renderProjectMemoryGroups(groups, buildMemoryCard));
      if (scope !== 'project') sections.push(el('div', 'mem-section-hdr', 'Global Knowledge (~/.ag-memory-mcp/global.db)'), ...(globalNodes.length ? globalNodes.map(buildMemoryCard) : [el('div', 'empty-state', 'No matching global memory nodes.')]));
      listHost.replaceChildren(...sections);

      const deMap = new Map();
      const pushDe = (d, pName) => { if (d?.id && !deMap.has(d.id)) deMap.set(d.id, pName && !d._projectName ? { ...d, _projectName: pName } : d); };
      for (const g of groups) for (const d of (g.deadEnds || [])) pushDe(d, g.workspaceName);
      for (const d of (res.deadEnds || [])) pushDe(d);
      if (!deMap.size && !res.projectInitialized && scope !== 'global' && (category === 'all' || category === 'dead_end') && fallbackMem?.deadEnds) {
        for (const d of fallbackMem.deadEnds) if (matchesQuery([d.errorPattern, d.attemptedSolution, d.rootCause, d.files], query)) pushDe(d);
      }
      renderDeadEnds(Array.from(deMap.values()));
    } catch (err) {
      if (seq !== reqSeq) return;
      listHost.replaceChildren(el('div', 'empty-state', `Memory search failed: ${err instanceof Error ? err.message : String(err)}`));
    }
  }

  catSel.addEventListener('change', () => { category = catSel.value; void load(); });
  searchIn.addEventListener('input', () => { query = searchIn.value.trim(); clearTimeout(timer); timer = setTimeout(() => { void load(); }, 140); });
  searchIn.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { clearTimeout(timer); query = searchIn.value.trim(); void load(); } });
  await load();
}