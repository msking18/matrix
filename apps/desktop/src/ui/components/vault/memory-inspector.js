/** @fileoverview Dual-Scope (.ag-memory-mcp Project + Global) Explorer & Anti-Loop Dead-Ends Manager. */
import { h } from '../core/dom.js';
import { mxButton, mxEmptyState, mxSegmented } from '../core/mx-primitives.js';
import { openMxDrawer } from '../core/mx-overlays.js';
import { renderSafeMarkdown, stripMarkdownPreview } from '../core/markdown-renderer.js';
import { renderProjectMemoryGroups } from './memory-project-groups.js';

const SCOPES = [['all', 'All'], ['project', 'Project'], ['global', 'Global']];
const CATEGORIES = ['all', 'architecture', 'decision', 'session', 'note', 'pattern', 'dead_end'];

const previewText = (s) => stripMarkdownPreview(s, 140);
const matchesQuery = (fields, q) => {
  const tokens = String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return true;
  const hay = fields.flatMap((f) => (Array.isArray(f) ? f : [f || ''])).join('\n').toLowerCase();
  return tokens.every((t) => hay.includes(t));
};

function openMemoryReaderDrawer(node) {
  openMxDrawer({
    title: node.title || 'Memory Node',
    subtitle: `${node._scope === 'global' ? 'Global' : 'Project'} · ${node.category || 'note'}`,
    wide: true,
    renderBody: (body, close) => {
      const metaLines = [];
      if (node.id) metaLines.push(`ID: ${node.id}${node.slug ? ` (${node.slug})` : ''}`);
      if (node.sourceProject) metaLines.push(`Source Project: ${node.sourceProject}`);
      if (node.tags?.length) metaLines.push(`Tags: ${node.tags.join(', ')}`);
      if (node.files?.length) metaLines.push(`Files: ${node.files.join(', ')}`);

      body.append(
        h('div', { className: 'mx-tool-meta' },
          h('span', { className: 'mx-tag', dataset: { tone: node._scope === 'global' ? 'ok' : 'warn' } }, node._scope === 'global' ? '[GLOBAL]' : '[PROJECT]'),
          h('span', { className: 'mx-tag' }, node.category || 'note'),
          node.techStack ? h('span', { className: 'mx-tag' }, node.techStack) : null,
          node.updatedAt ? h('span', { className: 'mx-tag' }, String(node.updatedAt).slice(0, 19).replace('T', ' ')) : null,
        ),
        metaLines.length ? h('div', { className: 'mx-meta-line' }, metaLines.join('\n')) : null,
        h('div', { className: 'mx-mem-md-body mx-mem-md-body--drawer' }, renderSafeMarkdown(node.summary || '_No summary text recorded._')),
        h('div', { className: 'mx-inline-actions' }, mxButton({ label: 'Close', variant: 'primary', onClick: close })),
      );
    },
  });
}

function buildMemoryCard(node) {
  const isGlobal = node._scope === 'global';
  const tagText = node.tags?.length ? node.tags.slice(0, 4).join(', ') : (node.techStack || node.id || '');
  const meta = [
    node.files?.length ? `Files: ${node.files.join(', ')}` : '',
    node.techStack ? `Stack: ${node.techStack}` : '',
    node.sourceProject ? `From: ${node.sourceProject}` : '',
  ].filter(Boolean).join(' · ');

  return h('div', {
    className: 'mx-tool-row',
    role: 'button',
    tabIndex: 0,
    dataset: { clickable: 'true' },
    onClick: () => openMemoryReaderDrawer(node),
    onKeydown: (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); openMemoryReaderDrawer(node); } },
  },
    h('div', { className: 'mx-tool-head' },
      h('div', { className: 'mx-tool-meta' },
        h('span', { className: 'mx-tag', dataset: { tone: isGlobal ? 'ok' : 'warn' } }, isGlobal ? '[GLOBAL]' : '[PROJECT]'),
        h('span', { className: 'mx-tag' }, node.category || 'note'),
        h('strong', null, node.title || node.id || 'Untitled'),
      ),
      tagText ? h('span', { className: 'mx-tag' }, tagText) : null,
    ),
    h('div', { className: 'mx-small' }, previewText(node.summary)),
    meta ? h('div', { className: 'mx-meta-line' }, meta) : null,
  );
}

/** Renders the Dual-Scope Memory Explorer (Project + Global `.ag-memory-mcp`) and Dead-Ends Manager. */
export async function renderMemoryInspector(host, ctx, onRescan) {
  let [scope, category, query, timer, reqSeq] = ['all', 'all', '', null, 0];
  const reopenedMap = new Map();

  const projBadge = h('span', { className: 'mx-tag' }, 'Project: ...');
  const globBadge = h('span', { className: 'mx-tag' }, 'Global: ...');
  const countBadge = h('span', { className: 'mx-tag' }, '0 nodes');
  const catSel = h('select', {
    className: 'mx-select',
    onChange: () => { category = catSel.value; void load(); },
  }, CATEGORIES.map((c) => h('option', { value: c }, c === 'all' ? 'Category: All' : c)));
  const searchIn = h('input', {
    className: 'mx-input',
    type: 'search',
    placeholder: 'Search project & global memory by title, summary, tags, files, or stack...',
    onInput: () => { query = searchIn.value.trim(); clearTimeout(timer); timer = setTimeout(() => { void load(); }, 140); },
    onKeydown: (ev) => { if (ev.key === 'Enter') { clearTimeout(timer); query = searchIn.value.trim(); void load(); } },
  });
  const listHost = h('div', { className: 'mx-tools-pane' });

  const memCard = h('section', { className: 'mx-tool-card' },
    h('div', { className: 'mx-tool-head' },
      h('div', { className: 'mx-tool-meta' }, h('h2', { className: 'mx-sec-title' }, 'Dual-Scope Memory Explorer (.ag-memory-mcp)'), projBadge, globBadge, countBadge),
      onRescan ? mxButton({ label: 'Rescan Customizations', size: 'sm', onClick: () => { void onRescan(); } }) : null,
    ),
    h('div', { className: 'mx-filter-bar' },
      mxSegmented({ items: SCOPES, value: scope, ariaLabel: 'Memory scope', onChange: (v) => { scope = v; void load(); } }),
      catSel,
      searchIn,
    ),
    listHost,
  );

  const deCountBadge = h('span', { className: 'mx-tag' }, '0 records');
  const deHost = h('div', { className: 'mx-tools-pane' });
  const deCard = h('section', { className: 'mx-tool-card' },
    h('div', { className: 'mx-tool-head' },
      h('div', { className: 'mx-tool-meta' }, h('h2', { className: 'mx-sec-title' }, 'Dead-Ends Manager (Anti-Loop)'), deCountBadge),
    ),
    deHost,
  );
  host.replaceChildren(memCard, deCard);

  const renderDeadEnds = (deadEnds) => {
    const catalogDeMap = new Map((ctx?.state?.customizations?.memory?.deadEnds || []).map((d) => [d.id, d]));
    const merged = deadEnds.map((de) => reopenedMap.get(de.id) || (catalogDeMap.get(de.id)?.status === 'REOPENED' ? catalogDeMap.get(de.id) : de));
    deCountBadge.textContent = `${merged.length} records`;
    if (!merged.length) {
      deHost.replaceChildren(mxEmptyState({ title: 'No dead-ends recorded', description: 'Anti-loop dead-ends captured during sessions will appear here.' }));
      return;
    }
    deHost.replaceChildren(...merged.map((de) => {
      const mkDeMd = (lbl, txt) => h('div', { className: 'mx-mem-md-body' },
        h('div', { className: 'mx-meta-line' }, lbl),
        renderSafeMarkdown(txt || '—'),
      );
      return h('div', { className: 'mx-tool-row' },
        h('div', { className: 'mx-tool-head' },
          h('div', { className: 'mx-tool-meta' },
            h('span', { className: 'mx-tag', dataset: { tone: de.status === 'ACTIVE' ? 'danger' : 'ok' } }, de.status || 'ACTIVE'),
            h('strong', null, de.errorPattern),
            h('span', { className: 'mx-tag', dataset: { tone: 'warn' } }, de.kind || 'error_loop'),
            de._projectName ? h('span', { className: 'mx-tag' }, de._projectName) : null,
          ),
          de.status === 'ACTIVE' ? mxButton({
            label: 'Reopen Dead-End',
            variant: 'primary',
            size: 'sm',
            onClick: async (ev) => {
              const b = ev.currentTarget;
              b.disabled = true;
              try {
                const res = await ctx.invokeIpc('memory:reopenDeadEnd', { deadEndId: de.id, reason: 'Reopened from Matrix Control Plane' });
                if (res?.reopened) reopenedMap.set(de.id, res.deadEnd || { ...de, status: 'REOPENED' });
                ctx.showToast?.(res?.reopened ? `Reopened dead-end: ${de.errorPattern}` : 'Dead-end record not found', res?.reopened ? 'info' : 'error');
                if (ctx?.state) ctx.state.customizations = await ctx.invokeIpc('customizations:getCatalog').catch(() => ctx.state.customizations);
                await load();
              } catch (err) { ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error'); if (b.isConnected) b.disabled = false; }
            },
          }) : null,
        ),
        mkDeMd('Attempted', de.attemptedSolution),
        mkDeMd('Root Cause', de.rootCause),
        de.files?.length ? h('div', { className: 'mx-meta-line' }, `Files: ${de.files.join(', ')}`) : null,
      );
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
      projBadge.dataset.tone = hasAnyInit ? 'ok' : groups.length ? 'warn' : '';
      projBadge.textContent = !ctx?.state?.workspaceDir && !groups.length ? 'No Project Open' : `${groups.filter((g) => g.initialized).length}/${groups.length} projects`;
      globBadge.dataset.tone = res.globalAvailable ? 'ok' : '';
      globBadge.textContent = res.globalAvailable ? 'Global: Connected' : 'Global: Unavailable';

      const globalNodes = (res.globalNodes || []).map((n) => ({ ...n, _scope: 'global' }));
      const projCount = groups.reduce((s, g) => s + (g.nodes?.length || 0), 0);
      countBadge.textContent = `${projCount + globalNodes.length} nodes`;

      const sections = [];
      if (scope !== 'global') sections.push(h('div', { className: 'mx-field-label' }, 'Project Memory · Grouped by Workspace'), renderProjectMemoryGroups(groups, buildMemoryCard));
      if (scope !== 'project') sections.push(
        h('div', { className: 'mx-field-label' }, 'Global Knowledge (~/.ag-memory-mcp/global.db)'),
        ...(globalNodes.length ? globalNodes.map(buildMemoryCard) : [mxEmptyState({ title: 'No matching global memory nodes', description: 'Try broadening your search or category filter.' })]),
      );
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
      listHost.replaceChildren(mxEmptyState({ title: 'Memory search failed', description: err instanceof Error ? err.message : String(err) }));
    }
  }

  await load();
}
