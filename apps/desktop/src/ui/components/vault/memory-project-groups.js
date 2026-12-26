/** @fileoverview Grouped project memory accordion renderer for Dual-Scope Memory Explorer. */

const el = (tag, cls, text, props, styles) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (styles) Object.assign(n.style, styles);
  return n;
};

/**
 * Renders project memory groups as collapsible `<details>` accordions.
 * @param {Array<{ workspaceDir: string, workspaceName: string, isActive?: boolean, initialized?: boolean, nodes?: any[], deadEnds?: any[] }>} projectGroups
 * @param {(node: any) => HTMLElement} buildMemoryCard
 * @returns {HTMLDivElement}
 */
export function renderProjectMemoryGroups(projectGroups, buildMemoryCard) {
  const wrap = el('div', 'view-stack', null, null, { gap: '8px', minHeight: '0' });
  if (!projectGroups?.length) {
    wrap.append(el('div', 'empty-state', 'No registered Matrix project workspaces yet. Open a project from Launchpad to inspect its memory.'));
    return wrap;
  }

  for (const g of projectGroups) {
    const nodes = Array.isArray(g.nodes) ? g.nodes : [];
    const deadEnds = Array.isArray(g.deadEnds) ? g.deadEnds : [];
    const details = el('details', 'mem-project-group', null, { open: Boolean(g.isActive) });

    const summary = el('summary', 'mem-project-summary', null, { title: g.workspaceDir || '' });
    const left = el('div', 'topbar-left', null, null, { flexWrap: 'wrap', gap: '6px' });
    left.append(el('strong', null, g.workspaceName || g.workspaceDir || 'Workspace'));
    if (g.isActive) left.append(el('span', 'badge badge-gold mono', '[ACTIVE]'));
    left.append(el('span', `badge ${g.initialized ? 'badge-openai' : ''} mono`, g.initialized ? 'SQLite' : 'Empty'));

    const right = el('div', 'topbar-right', null, null, { gap: '6px' });
    right.append(el('span', 'badge mono', `${nodes.length} nodes`));
    if (deadEnds.length > 0) {
      right.append(el('span', 'badge badge-danger mono', `${deadEnds.length} dead-end${deadEnds.length === 1 ? '' : 's'}`));
    }
    summary.append(left, right);

    const body = el('div', 'mem-project-body');
    if (g.workspaceDir) {
      body.append(el('div', 'mono muted', g.workspaceDir, null, { fontSize: '11px', wordBreak: 'break-all' }));
    }
    if (nodes.length) {
      for (const n of nodes) {
        body.append(buildMemoryCard({ ...n, _scope: 'project', _projectName: g.workspaceName }));
      }
    } else {
      body.append(el('div', 'muted', 'No matching memory nodes in this project.', null, { fontSize: '12px' }));
    }

    details.append(summary, body);
    wrap.append(details);
  }
  return wrap;
}
