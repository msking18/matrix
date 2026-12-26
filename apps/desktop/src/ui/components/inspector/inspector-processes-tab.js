/** @fileoverview Inspector Processes tab listing substantive background/long-running/failed tasks. */
import { h } from '../core/dom.js';
import { icon } from '../core/icon.js';
import { getStateMeta } from '../core/state-registry.js';

/** Returns true strictly for explicit background processes (`isBackground: true`) or currently running tasks. */
export function isSubstantiveProcess(task) {
  if (!task) return false;
  if (task.isBackground || task.background) return true;
  return String(task.status || '').toLowerCase() === 'running';
}

/** Sorts processes with `running` pinned at top, then newest-first. */
export function sortProcesses(tasks) {
  return [...(tasks || [])].sort((a, b) => {
    const aRun = String(a?.status || '').toLowerCase() === 'running' ? 0 : 1;
    const bRun = String(b?.status || '').toLowerCase() === 'running' ? 0 : 1;
    if (aRun !== bRun) return aRun - bRun;
    return String(b?.startedAt || b?.createdAt || '').localeCompare(String(a?.startedAt || a?.createdAt || ''));
  });
}

/** Renders the Inspector `Processes` tab; clicking a row opens the dismissible Terminal pop-up modal. */
export function renderInspectorProcessesTab(host, { ctx, nodeId, showAll = false, onToggleShowAll, onOpenTerminal, onSyncCount }) {
  host.replaceChildren(h('div', { className: 'muted mono inspector-loading' }, 'Loading processes...'));
  void (async () => {
    try {
      let tasks = [];
      try {
        const api = typeof window !== 'undefined' ? window.matrixApi : null;
        const filter = nodeId ? { nodeId } : undefined;
        const res = typeof api?.tasksList === 'function' ? await api.tasksList(filter) : await ctx.invokeIpc?.('tasks:list', filter);
        tasks = Array.isArray(res) ? res : (Array.isArray(res?.tasks) ? res.tasks : []);
      } catch { tasks = []; }
      if (host.isConnected === false) return;

      const sorted = sortProcesses(tasks);
      const runningCount = sorted.filter((t) => String(t?.status || '').toLowerCase() === 'running').length;
      onSyncCount?.(runningCount);

      const substantive = sorted.filter(isSubstantiveProcess);
      const hiddenCount = sorted.length - substantive.length;
      const visible = showAll ? sorted : substantive;

      const filterRow = h('div', { className: 'inspector-filter-bar' },
        h('span', { className: 'mx-meta-line' }, `${runningCount} running · ${sorted.length} total`),
        hiddenCount > 0 ? h('button', {
          className: 'btn btn-xs btn-ghost', type: 'button',
          onClick: () => onToggleShowAll?.(!showAll),
        }, showAll ? 'Active & Key' : `Show all (${sorted.length})`) : null,
        h('button', {
          className: 'btn btn-xs btn-ghost', type: 'button',
          onClick: () => onOpenTerminal?.(null),
        }, icon('terminal', { size: 16 }), 'Open Terminal'),
      );

      if (!visible.length) {
        host.replaceChildren(filterRow, h('div', { className: 'muted mono inspector-empty' }, 'No active or notable background processes.'));
        return;
      }

      const list = h('div', { className: 'inspector-process-list' }, ...visible.map((t) => {
        const st = getStateMeta(t.status);
        const stKey = String(t.status || '').toLowerCase();
        const running = stKey === 'running';
        const stopped = stKey === 'killed' || stKey === 'stopped' || stKey === 'aborted';
        const card = h('button', {
          className: 'inspector-sub-card inspector-process-card',
          type: 'button',
          onClick: () => onOpenTerminal?.(t.id),
        },
        h('div', { className: 'inspector-process-top' },
          icon(st.icon, { size: 16 }),
          h('span', { className: 'mono inspector-process-cmd' }, t.command || t.title || t.id),
          h('span', { className: running ? 'badge badge-gold' : stopped ? 'badge' : (t.exitCode === 0 ? 'badge badge-openai' : 'badge badge-danger') }, st.label),
        ),
        t.cwd ? h('div', { className: 'muted mono inspector-process-cwd' }, t.cwd) : null,
        );
        return card;
      }));
      host.replaceChildren(filterRow, list);
    } catch {
      if (host.isConnected !== false) host.replaceChildren(h('div', { className: 'muted mono inspector-empty' }, 'Unable to load background processes.'));
    }
  })();
}
