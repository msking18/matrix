/** @fileoverview Filterable Workspace Tasks Inspector tab renderer for the Node Harness drawer. */

import { icon } from '../core/icon.js';
const STATUS_ICON = { pending: 'queued', in_progress: 'running', blocked: 'blocked', completed: 'done', skipped: 'skipped', failed: 'failed' };
const NEXT_STATUS = { pending: 'in_progress', in_progress: 'completed', completed: 'pending', skipped: 'pending', blocked: 'pending', failed: 'pending' };
const FILTERS = [['all', 'All'], ['pending', 'Pending'], ['in_progress', 'Active'], ['blocked', 'Blocked'], ['completed', 'Done']];

const mk = (tag, cls, text, props, css) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (props) for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('aria-') || k.startsWith('data-')) n.setAttribute(k, String(v));
    else n[k] = v;
  }
  if (css) Object.assign(n.style, css);
  return n;
};

/** Counts non-terminal tasks (`pending`, `in_progress`, `blocked`) for the Inspector Tasks badge. */
export function countActiveTasks(tasks) {
  if (!Array.isArray(tasks)) return 0;
  return tasks.filter((t) => t?.status === 'pending' || t?.status === 'in_progress' || t?.status === 'blocked').length;
}

/** Renders the filterable `Tasks` tab (`This Chat` / `All Workspace`, status filter, blockers, owner, jump-to-chat). */
export function renderInspectorTasksTab(body, {
  mode = 'project', node, conversationId, ctx, scope = 'node', statusFilter = 'all', onScopeChange, onFilterChange, onCountChange, onTaskMutated,
} = {}) {
  const isProj = mode === 'project';
  let curScope = isProj && scope === 'workspace' ? 'workspace' : 'node';
  let curFilter = statusFilter || 'all';
  let seq = 0;

  const listBox = mk('div', 'inspector-task-list');
  const scopeBar = mk('div', 'inspector-scope-bar');
  const filterBar = mk('div', 'inspector-task-filters');

  const syncControls = () => {
    scopeBar.hidden = !isProj;
    if (!isProj) { scopeBar.replaceChildren(); } else {
      const chatBtn = mk('button', `inspector-scope-btn${curScope === 'node' ? ' is-active' : ''}`, 'This Chat', { type: 'button', 'data-scope': 'node' });
      const wsBtn = mk('button', `inspector-scope-btn${curScope === 'workspace' ? ' is-active' : ''}`, 'All Workspace', { type: 'button', 'data-scope': 'workspace' });
      chatBtn.addEventListener('click', () => {
        if (curScope === 'node') return;
        curScope = 'node';
        if (onScopeChange) onScopeChange('node'); else void loadAndRender();
      });
      wsBtn.addEventListener('click', () => {
        if (curScope === 'workspace') return;
        curScope = 'workspace';
        if (onScopeChange) onScopeChange('workspace'); else void loadAndRender();
      });
      scopeBar.replaceChildren(chatBtn, wsBtn);
    }

    filterBar.replaceChildren(...FILTERS.map(([val, lbl]) => {
      const btn = mk('button', `inspector-task-filter-btn${curFilter === val ? ' is-active' : ''}`, lbl, { type: 'button', 'data-status': val });
      btn.addEventListener('click', () => {
        if (curFilter === val) return;
        curFilter = val;
        if (onFilterChange) onFilterChange(val); else void loadAndRender();
      });
      return btn;
    }));
  };

  const mutate = async (channel, payload) => {
    try {
      await ctx.invokeIpc(channel, { mode: isProj ? 'project' : 'quick_chat', ...(isProj ? {} : { conversationId }), ...payload });
      onTaskMutated?.();
      await loadAndRender();
    } catch (err) {
      ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const renderRows = (tasks) => {
    if (!tasks.length) {
      listBox.replaceChildren(mk('div', 'muted mono', 'No tasks match this filter.', null, { fontSize: '11px', padding: '6px 2px' }));
      return;
    }
    const rows = [];
    for (const t of tasks) {
      const st = String(t.status || 'pending');
      const row = mk('div', `inspector-task-row is-${st}`, null, { 'data-task-id': t.id });
      const top = mk('div', 'inspector-task-row-top');
      const stBtn = mk('button', 'harness-task-status-btn', null, { type: 'button', title: `Cycle status (${st})`, 'data-action': 'toggle-status' });
      stBtn.append(icon(STATUS_ICON[st] || 'queued'));
      stBtn.addEventListener('click', () => {
        void mutate('agentTasks:update', { ...(t.nodeId ? { nodeId: t.nodeId } : {}), taskId: t.id, status: NEXT_STATUS[st] || 'pending' });
      });
      const delBtn = mk('button', 'btn btn-xs btn-ghost', null, { type: 'button', title: 'Delete task', 'aria-label': 'Delete task', 'data-action': 'delete' });
      delBtn.append(icon('delete'));
      delBtn.addEventListener('click', () => {
        void mutate('agentTasks:delete', { ...(t.nodeId ? { nodeId: t.nodeId } : {}), taskId: t.id });
      });
      top.append(stBtn, mk('span', 'inspector-task-title', t.title), delBtn);

      const meta = mk('div', 'inspector-task-meta');
      meta.append(mk('span', `harness-task-pill is-${st} mono`, st));
      const blockers = Array.isArray(t.blockedBy) ? t.blockedBy.length : 0;
      if (blockers > 0 && !t.isReady && st !== 'completed' && st !== 'skipped') {
        meta.append(mk('span', 'harness-task-pill is-blocked mono', `Blocked by ${blockers}`, { 'data-pill': 'blocked' }));
      } else if (t.isReady) {
        meta.append(mk('span', 'harness-task-pill is-completed mono', 'Ready', { 'data-pill': 'ready' }));
      }
      meta.append(mk('span', 'harness-task-pill mono', t.ownerKind || 'node', { 'data-pill': 'owner', title: t.ownerId || '' }));
      if (t.nodeId && t.nodeId !== node?.id) {
        const jumpBtn = mk('button', 'btn btn-xs btn-ghost', 'Chat →', { type: 'button', title: `Open chat ${t.nodeId}`, 'data-action': 'jump-chat' });
        jumpBtn.addEventListener('click', () => void ctx?.openNodeHarness?.(t.nodeId));
        meta.append(jumpBtn);
      }
      row.append(top);
      if (t.description && String(t.description).trim()) {
        row.append(mk('div', 'harness-task-desc muted', String(t.description).trim(), { title: String(t.description).trim() }));
      }
      row.append(meta);
      rows.push(row);
    }
    const doneTasks = tasks.filter((t) => t.status === 'completed' || t.status === 'skipped');
    if (doneTasks.length > 0) {
      const clrBtn = mk('button', 'btn btn-xs btn-ghost', `Clear done (${doneTasks.length})`, { type: 'button', 'data-action': 'clear-done' });
      clrBtn.addEventListener('click', () => {
        void (async () => {
          for (const dt of doneTasks) {
            await ctx.invokeIpc('agentTasks:delete', { mode: isProj ? 'project' : 'quick_chat', ...(isProj ? { nodeId: dt.nodeId } : { conversationId }), taskId: dt.id });
          }
          onTaskMutated?.();
          await loadAndRender();
        })();
      });
      filterBar.append(clrBtn);
    }
    listBox.replaceChildren(...rows);
  };

  const loadAndRender = async () => {
    const token = ++seq;
    syncControls();
    listBox.replaceChildren(mk('div', 'muted mono', 'Loading tasks...', null, { fontSize: '11px' }));
    try {
      const res = await ctx.invokeIpc('agentTasks:list', {
        mode: isProj ? 'project' : 'quick_chat',
        nodeId: isProj ? node?.id : undefined,
        conversationId: !isProj ? conversationId : undefined,
        scope: curScope,
        ...(curFilter !== 'all' ? { status: curFilter } : {}),
      });
      if (token !== seq || body.isConnected === false) return;
      const tasks = Array.isArray(res?.tasks) ? res.tasks : [];
      if (curFilter === 'all') onCountChange?.(countActiveTasks(tasks));
      renderRows(tasks);
    } catch (err) {
      if (token !== seq || body.isConnected === false) return;
      listBox.replaceChildren(mk('div', 'badge badge-danger', err instanceof Error ? err.message : String(err)));
    }
  };

  body.replaceChildren(scopeBar, filterBar, listBox);
  void loadAndRender();
}
