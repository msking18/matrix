/** @fileoverview Pure sorting, substantive-vs-routine filtering, and per-turn grouping helpers for sub-agent runs. */

/** Returns true when a sub-agent run is active or substantive (vs. a routine completed fast-path call). */
export function isSubstantiveSubAgent(item) {
  if (!item) return false;
  const st = String(item.status || 'RUNNING').toUpperCase();
  if (st === 'RUNNING' || st === 'FAILED' || st === 'ABORTED') return true;
  if (item.isBackground) return true;
  if (item.isolation === 'worktree') return true;
  if (Array.isArray(item.editedFiles) && item.editedFiles.length > 0) return true;
  if (item.fastPath) return false;
  return true;
}

/** Sorts sub-agent runs with `RUNNING` pinned at the top, then newest-first (`createdAt DESC`). */
export function sortSubAgentRuns(items) {
  return [...(items || [])].sort((a, b) => {
    const aRun = String(a?.status || '').toUpperCase() === 'RUNNING' ? 0 : 1;
    const bRun = String(b?.status || '').toUpperCase() === 'RUNNING' ? 0 : 1;
    if (aRun !== bRun) return aRun - bRun;
    return String(b?.createdAt || '').localeCompare(String(a?.createdAt || ''));
  });
}

/** Groups non-running completed/terminal runs by `parentTurnId` / `batchId` while preserving newest-first order. */
export function groupCompletedByTurn(items) {
  const groups = new Map();
  for (const item of items || []) {
    const key = item?.parentTurnId || item?.batchId || 'recent';
    if (!groups.has(key)) groups.set(key, { key, label: key === 'recent' ? 'Recent completed' : `Turn ${String(key).slice(0, 8)}`, items: [] });
    groups.get(key).items.push(item);
  }
  return [...groups.values()];
}
