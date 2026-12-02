/** @fileoverview Subtle inline transcript milestone row renderer for Agent Task System events. */

const STATUS_ICONS = {
  pending: '○',
  in_progress: '◐',
  blocked: '⊘',
  completed: '✓',
  skipped: '⏭',
  failed: '✕',
};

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
  const icon = STATUS_ICONS[st] || '○';

  const row = mk('div', `harness-task-milestone is-${st}`);
  if (task?.id) row.dataset.taskId = String(task.id);
  row.append(
    mk('span', 'harness-task-milestone-icon', icon),
    mk('span', 'harness-task-milestone-title', `Task: ${title}`),
    mk('span', 'muted', '→'),
    mk('span', `harness-task-pill is-${st} mono`, st),
  );
  return row;
}
