/** @fileoverview Subtle inline transcript milestone row renderer for Agent Task System events. */

import { icon } from '../core/icon.js';
const STATUS_ICONS = { pending: 'queued', in_progress: 'running', blocked: 'blocked', completed: 'done', skipped: 'skipped', failed: 'failed' };

const mk = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
};

/**
 * Renders a compact CSP-safe inline milestone row (`[icon] Task: <title> -> <status>`).
 * @param {{ id?: string, title?: string, status?: string }} task
 * @returns {HTMLElement}
 */
export function createTaskMilestoneRow(task) {
  const st = String(task?.status || 'pending');
  const title = String(task?.title || 'Untitled task');
  const iconName = STATUS_ICONS[st] || 'queued';

  const row = mk('div', `harness-task-milestone is-${st}`);
  if (task?.id) row.dataset.taskId = String(task.id);
  row.append(
    (() => { const s = mk('span', 'harness-task-milestone-icon'); s.append(icon(iconName)); return s; })(),
    mk('span', 'harness-task-milestone-title', `Task: ${title}`),
    mk('span', 'muted', '\u2192'),
    mk('span', `harness-task-pill is-${st} mono`, st),
  );
  return row;
}
