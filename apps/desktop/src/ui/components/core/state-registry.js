/** @fileoverview Unified 12-state registry mapping backend statuses to v3 icon + label + tone. */

const STATES = {
  queued: { key: 'queued', label: 'Queued', icon: 'queued', tone: 'muted' },
  running: { key: 'running', label: 'Running', icon: 'running', tone: 'active' },
  needsYou: { key: 'needs-you', label: 'Needs you', icon: 'needs-you', tone: 'warn' },
  gated: { key: 'gated', label: 'Gated', icon: 'gated', tone: 'secondary' },
  waiting: { key: 'waiting', label: 'Waiting', icon: 'waiting', tone: 'muted' },
  blocked: { key: 'blocked', label: 'Blocked', icon: 'blocked', tone: 'secondary' },
  conflict: { key: 'conflict', label: 'Conflict', icon: 'conflict', tone: 'danger' },
  done: { key: 'done', label: 'Done', icon: 'done', tone: 'secondary' },
  stopped: { key: 'stopped', label: 'Stopped', icon: 'stop', tone: 'muted' },
  skipped: { key: 'skipped', label: 'Skipped', icon: 'skipped', tone: 'muted' },
  deadEnd: { key: 'dead-end', label: 'Dead end', icon: 'dead-end', tone: 'muted' },
  failed: { key: 'failed', label: 'Failed', icon: 'failed', tone: 'danger' },
  archived: { key: 'archived', label: 'Archived', icon: 'archived', tone: 'muted' },
};

/** Maps a raw node, task, or swarm worker status string to its v3 state metadata. */
export function getStateMeta(rawStatus) {
  const s = String(rawStatus || 'IDLE').trim().toUpperCase();
  if (s === 'RUNNING' || s === 'IN_PROGRESS' || s === 'STREAMING' || s === 'EXECUTE') return STATES.running;
  if (s === 'WAITING_APPROVAL' || s === 'NEEDS_YOU' || s === 'APPROVAL_REQUIRED') return STATES.needsYou;
  if (s === 'GATED' || s === 'CONFIDENCE_GATE') return STATES.gated;
  if (s === 'WAITING') return STATES.waiting;
  if (s === 'BLOCKED') return STATES.blocked;
  if (s === 'CONFLICT') return STATES.conflict;
  if (s === 'COMPLETED' || s === 'DONE' || s === 'MERGED') return STATES.done;
  if (s === 'KILLED' || s === 'STOPPED' || s === 'ABORTED') return STATES.stopped;
  if (s === 'SKIPPED' || s === 'CANCELLED') return STATES.skipped;
  if (s === 'DEAD_END' || s === 'DEADEND') return STATES.deadEnd;
  if (s === 'FAILED' || s === 'ERROR') return STATES.failed;
  if (s === 'ARCHIVED') return STATES.archived;
  return STATES.queued;
}
