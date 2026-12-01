/**
 * @fileoverview One-time pre-v2 helper converting multi-feature legacy workspaces
 * into Canvas Groups inside `.matrix/conversation-graph.json` so merged graphs stay organized.
 */
import type { MatrixDatabase } from '../../../../../packages/storage/src/index.ts';
import {
  loadGraphOverlayState, saveGraphOverlayState, type GroupColor,
} from './project-graph-overlay.helper.ts';

type SqlRow = Record<string, unknown>;
const GROUP_COLORS: GroupColor[] = ['indigo', 'emerald', 'violet', 'amber', 'cyan'];

/**
 * If a legacy v1 DB has `> 1` non-archived feature, creates a Canvas Group per feature
 * in `.matrix/conversation-graph.json`, assigns its nodes, and clears colliding positions.
 */
export function syncLegacyFeatureGroups(db: MatrixDatabase, workspaceDir: string): void {
  const ver = (db.raw.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined)?.user_version ?? 0;
  if (ver >= 2) return;
  const hasFeat = Boolean(db.raw.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'features'").get());
  if (!hasFeat) return;
  const feats = db.raw.prepare('SELECT id, title FROM features WHERE archived_at IS NULL ORDER BY created_at ASC, id ASC').all() as SqlRow[];
  if (feats.length <= 1) return;
  const cols = db.raw.prepare('PRAGMA table_info(conversation_nodes)').all() as Array<{ name?: string }>;
  if (!cols.some((c) => c.name === 'feature_id')) return;

  const state = loadGraphOverlayState(workspaceDir, false);
  let changed = false;
  feats.forEach((f, idx) => {
    const fid = String(f.id), title = String(f.title || fid), gid = `grp-feat-${fid}`;
    const nodeRows = db.raw.prepare('SELECT id FROM conversation_nodes WHERE feature_id = ? AND archived_at IS NULL').all(fid) as SqlRow[];
    if (nodeRows.length === 0) return;
    if (!state.groups.some((g) => g.id === gid)) {
      state.groups.push({ id: gid, name: title, color: GROUP_COLORS[idx % GROUP_COLORS.length]!, description: 'Migrated from legacy feature', createdAt: new Date().toISOString() });
      changed = true;
    }
    for (const nr of nodeRows) {
      const nid = String(nr.id);
      const cur = state.nodeMeta[nid] ?? { phase: 'DESIGN', groupId: null, isTemporary: false };
      if (!cur.groupId) { state.nodeMeta[nid] = { ...cur, groupId: gid }; changed = true; }
      if (state.nodePositions[nid]) { delete state.nodePositions[nid]; changed = true; }
    }
  });
  if (changed) saveGraphOverlayState(workspaceDir, state);
}
