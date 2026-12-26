/**
 * @fileoverview Token-efficient multi-parent Cognitive Handoff compiler, flat-lineage
 * merger/pruner, DAG cycle detector, and Temporary-node directional guard.
 */
import type { ConversationEdgeRecord, ConversationNodeRecord } from '../../../../../packages/shared-types/src/index.ts';
import type { MatrixDatabase, TurnsRepository } from '../../../../../packages/storage/src/index.ts';

export const HANDOFF_TOTAL_BUDGET = 1400;
const OPEN_TAG = '<MATRIX_COGNITIVE_HANDOFF>';
const CLOSE_TAG = '</MATRIX_COGNITIVE_HANDOFF>';
const SUBACK_RE = /^\s*\[(SUBAGENT_COMPLETION_ACK|SUBAGENT_BATCH_COMPLETE|HANDOFF_LINKED)\]/;
const PRECEDENCE_NOTE =
  'Note: Upstream handoff reflects parent thread state at link time. For workspace architecture, invariants, and dead-ends, .ag-memory-mcp and current files on disk are authoritative. Use read_parent_context(sourceNodeId) only if verbatim parent messages are needed.';

const stripTags = (raw: string): string =>
  raw.trim().replace(/^<MATRIX_COGNITIVE_HANDOFF>\s*/i, '').replace(/\s*<\/MATRIX_COGNITIVE_HANDOFF>$/i, '').trim();

const clip = (text: string, max: number): string => {
  const s = text.replace(/\s+/g, ' ').trim();
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
};

/** Rejects `Temporary -> Persistent` links unless the temporary source is promoted first. */
export function assertTemporaryLinkAllowed(
  sourceTitle: string, sourceTemp: boolean, targetTemp: boolean,
): void {
  if (sourceTemp && !targetTemp) {
    throw new Error(
      `Temporary conversation "${sourceTitle}" cannot link into a persistent conversation. Promote "${sourceTitle}" to persistent first, or mark the target as Temporary.`,
    );
  }
}

/** Returns true if adding `sourceNodeId -> targetNodeId` would create a cycle in the DAG. */
export function wouldCreateCycle(
  nodes: ReadonlyArray<{ id: string; parentNodeId: string | null }>,
  edges: ReadonlyArray<Pick<ConversationEdgeRecord, 'sourceNodeId' | 'targetNodeId'>>,
  sourceNodeId: string,
  targetNodeId: string,
): boolean {
  if (sourceNodeId === targetNodeId) return true;
  const parents = new Map<string, Set<string>>();
  const addParent = (child: string, parent: string | null) => {
    if (!parent) return;
    const set = parents.get(child) ?? new Set<string>();
    set.add(parent);
    parents.set(child, set);
  };
  for (const n of nodes) addParent(n.id, n.parentNodeId);
  for (const e of edges) addParent(e.targetNodeId, e.sourceNodeId);

  const visited = new Set<string>();
  const stack = [sourceNodeId];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === targetNodeId) return true;
    if (visited.has(cur)) continue;
    visited.add(cur);
    for (const p of parents.get(cur) ?? []) stack.push(p);
  }
  return false;
}

/** Extracts flat ancestor `id (title)` pointers from an existing handoff packet (no recursive prose). */
function extractAncestors(handoffMd?: string | null): string[] {
  if (!handoffMd) return [];
  const out = new Set<string>();
  const body = stripTags(handoffMd);
  for (const m of body.matchAll(/(?:^|\n)(?:source_node:|### Upstream Source:)\s*([^\n]+)/g)) {
    const val = m[1]?.trim();
    if (val) out.add(val);
  }
  const ancLine = body.match(/(?:^|\n)ancestors:\s*([^\n]+)/);
  if (ancLine?.[1]) {
    for (const item of ancLine[1].split(',').map((s) => s.trim()).filter(Boolean)) out.add(item);
  }
  return [...out];
}

/** Builds a compact, flat single-source digest body (without outer `<MATRIX_COGNITIVE_HANDOFF>` tags). */
export function compileParentDigestBody(params: {
  sourceNode: ConversationNodeRecord;
  sourcePhase?: string;
  reason: string;
  turnsRepo?: Pick<TurnsRepository, 'listNodeTranscript'>;
}): { sourceId: string; body: string } {
  const { sourceNode, sourcePhase, reason, turnsRepo } = params;
  const allTurns = turnsRepo?.listNodeTranscript(sourceNode.id) ?? [];
  const touched = new Set<string>();
  for (const t of allTurns) {
    for (const a of t.attachments ?? []) { if (a?.path) touched.add(a.path); }
    for (const ev of t.events ?? []) {
      const p = ev.payload as Record<string, unknown> | undefined;
      if (ev.eventType === 'tool_diff' && typeof p?.filePath === 'string') touched.add(p.filePath);
      else if (ev.eventType === 'tool_result' && p?.ok !== false && typeof p?.editedFile === 'string') touched.add(p.editedFile);
    }
  }
  const subTurns = allTurns.filter((t) => (t.role === 'user' || t.role === 'assistant') && t.content.trim() && !SUBACK_RE.test(t.content));
  const firstUser = subTurns.find((t) => t.role === 'user')?.content;
  const lastAsst = [...subTurns].reverse().find((t) => t.role === 'assistant')?.content;
  const ancestors = extractAncestors(sourceNode.cognitiveHandoffMd).filter((a) => !a.startsWith(sourceNode.id));

  const lines = [
    `### Upstream Source: ${sourceNode.id} (${sourceNode.title})`,
    `phase: ${sourcePhase ?? 'DESIGN'} | model: ${sourceNode.activeProvider}/${sourceNode.activeModelId} | reason: ${reason}`,
    ...(sourceNode.source && sourceNode.source !== 'matrix' ? [`source_origin: ${sourceNode.source}`] : []),
    `memory_anchors: ${sourceNode.memoryNodeIds.join(', ') || 'none'}`,
    ...(touched.size ? [`touched_files: ${[...touched].slice(0, 10).join(', ')}`] : []),
    ...(ancestors.length ? [`ancestors: ${ancestors.slice(0, 6).join(', ')}`] : []),
    ...(firstUser ? [`goal: ${clip(firstUser, 200)}`] : []),
    ...(lastAsst ? [`outcome: ${clip(lastAsst, 340)}`] : []),
  ];
  return { sourceId: sourceNode.id, body: lines.join('\n') };
}

/** Parses existing `<MATRIX_COGNITIVE_HANDOFF>` into keyed `sourceId -> section` blocks. */
export function parseHandoffSections(handoffMd?: string | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!handoffMd?.trim()) return map;
  const body = stripTags(handoffMd).replace(PRECEDENCE_NOTE, '').trim();
  const blocks = body.split(/(?=^### Upstream Source:\s*)/m).map((b) => b.trim()).filter(Boolean);
  for (const block of blocks) {
    const m = block.match(/^### Upstream Source:\s*([^\s(]+)/);
    if (m?.[1]) { map.set(m[1], block); continue; }
    const leg = block.match(/(?:^|\n)source_node:\s*([^\s(]+)/);
    if (leg?.[1]) map.set(leg[1], block);
  }
  return map;
}

function renderBudgetedSections(sections: Map<string, string>): string {
  if (!sections.size) return '';
  const perCap = Math.max(240, Math.floor((HANDOFF_TOTAL_BUDGET - PRECEDENCE_NOTE.length - 80) / sections.size));
  const parts = [PRECEDENCE_NOTE];
  for (const block of sections.values()) {
    parts.push(block.length <= perCap ? block : `${block.slice(0, perCap - 1).trimEnd()}…`);
  }
  return `${OPEN_TAG}\n${parts.join('\n\n')}\n${CLOSE_TAG}`;
}

/** Merges or overwrites a parent digest onto an existing `<MATRIX_COGNITIVE_HANDOFF>` packet. */
export function mergeHandoffPackets(params: {
  existingMd?: string | null;
  incoming: { sourceId: string; body: string };
  mode: 'merge' | 'overwrite';
}): string {
  const sections = params.mode === 'merge' ? parseHandoffSections(params.existingMd) : new Map<string, string>();
  sections.set(params.incoming.sourceId, params.incoming.body);
  return renderBudgetedSections(sections);
}

/** Removes `sourceNodeId` from a merged `<MATRIX_COGNITIVE_HANDOFF>` packet, returning `null` if empty. */
export function pruneHandoffSource(existingMd: string | null | undefined, sourceNodeId: string): string | null {
  const sections = parseHandoffSections(existingMd);
  if (!sections.delete(sourceNodeId)) return existingMd ?? null;
  return sections.size ? renderBudgetedSections(sections) : null;
}

/** Prunes `sourceNodeId` from `targetNodeId`'s `cognitive_handoff_md` (and clears `parent_node_id` if matching). */
export function pruneTargetNodeHandoffDb(db: MatrixDatabase, targetNodeId: string, sourceNodeId: string): void {
  const row = db.raw.prepare('SELECT parent_node_id, cognitive_handoff_md FROM conversation_nodes WHERE id = ?').get(targetNodeId) as
    | { parent_node_id?: string | null; cognitive_handoff_md?: string | null }
    | undefined;
  if (!row) return;
  const nextMd = pruneHandoffSource(row.cognitive_handoff_md, sourceNodeId);
  const clearParent = row.parent_node_id === sourceNodeId;
  db.raw.prepare(
    `UPDATE conversation_nodes SET cognitive_handoff_md = ?${clearParent ? ', parent_node_id = NULL' : ''} WHERE id = ?`,
  ).run(nextMd, targetNodeId);
}
