/**
 * @fileoverview Read-only `read_parent_context` tool implementation for on-demand
 * inspection of linked upstream DAG conversations (parent branches or imported threads).
 */
import type { DagRepository, TurnsRepository } from '../../../../../../packages/storage/src/index.ts';

const MAX_OUTPUT_CHARS = 20000;
const SUBACK_RE = /^\s*\[(SUBAGENT_COMPLETION_ACK|SUBAGENT_BATCH_COMPLETE|HANDOFF_LINKED)\]/;

function isLinkedUpstreamAncestor(
  dagRepo: DagRepository,
  projectId: string,
  currentNodeId: string,
  targetSourceId: string,
): boolean {
  const { nodes, edges } = dagRepo.getWorkspaceGraph(projectId, true);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const parents = new Map<string, Set<string>>();
  const addParent = (child: string, parent?: string | null) => {
    if (!parent) return;
    const set = parents.get(child) ?? new Set<string>();
    set.add(parent);
    parents.set(child, set);
  };
  for (const n of nodes) addParent(n.id, n.parentNodeId);
  for (const e of edges) addParent(e.targetNodeId, e.sourceNodeId);

  const visited = new Set<string>();
  const stack = [...(parents.get(currentNodeId) ?? [])];
  const curHandoff = byId.get(currentNodeId)?.cognitiveHandoffMd ?? '';
  for (const m of curHandoff.matchAll(/(?:### Upstream Source:|source_node:|ancestors:)\s*([^\n]+)/g)) {
    for (const tok of m[1]?.split(/[,\s()]+/) ?? []) {
      if (tok && byId.has(tok)) stack.push(tok);
    }
  }

  while (stack.length > 0) {
    const id = stack.pop()!;
    if (id === targetSourceId) return true;
    if (visited.has(id)) continue;
    visited.add(id);
    for (const p of parents.get(id) ?? []) stack.push(p);
  }
  return false;
}

/** Reads bounded verbatim user/assistant turns from a linked upstream DAG conversation node. */
export function runReadParentContext(params: {
  dagRepo?: DagRepository;
  turnsRepo?: TurnsRepository;
  projectId?: string;
  currentNodeId?: string;
  sourceNodeId: string;
  limitTurns?: number;
  turnIndex?: number;
  charOffset?: number;
}): string {
  const { dagRepo, turnsRepo, projectId, currentNodeId } = params;
  const sourceId = String(params.sourceNodeId || '').trim();
  if (!dagRepo || !turnsRepo || !projectId || !currentNodeId) {
    throw new Error('read_parent_context is unavailable outside an active project conversation.');
  }
  if (!sourceId) throw new Error('sourceNodeId is required.');
  if (sourceId === currentNodeId) throw new Error('sourceNodeId must refer to an upstream parent, not the current node.');
  if (!isLinkedUpstreamAncestor(dagRepo, projectId, currentNodeId, sourceId)) {
    throw new Error(`Node "${sourceId}" is not a linked upstream parent or ancestor of "${currentNodeId}".`);
  }

  const limit = Math.max(1, Math.min(12, Math.floor(Number(params.limitTurns) || 6)));
  const turns = turnsRepo.listNodeTranscript(sourceId)
    .filter((t) => (t.role === 'user' || t.role === 'assistant') && t.content.trim().length > 0 && !SUBACK_RE.test(t.content))
    .slice(-limit);
  if (!turns.length) return `Upstream node "${sourceId}" has no recorded user/assistant turns.`;

  if (typeof params.turnIndex === 'number' && Number.isFinite(params.turnIndex)) {
    const idx = Math.max(1, Math.min(turns.length, Math.floor(params.turnIndex))) - 1;
    const t = turns[idx]!;
    const body = t.content.trim();
    const offset = Math.max(0, Math.floor(Number(params.charOffset) || 0));
    const slice = body.slice(offset, offset + MAX_OUTPUT_CHARS - 240);
    const end = offset + slice.length;
    const note = end < body.length ? `\n…[truncated at ${end}/${body.length} chars; pass turnIndex=${idx + 1}, charOffset=${end} to continue]` : '';
    return `Upstream "${sourceId}" [${idx + 1}/${turns.length}] ${t.role.toUpperCase()} (chars ${offset}..${end}/${body.length}):\n\n${slice}${note}`;
  }

  const bodies = turns.map((t) => t.content.trim());
  const totalBudget = MAX_OUTPUT_CHARS - 260 - turns.length * 24;
  const caps = new Array<number>(turns.length).fill(0);
  let remaining = Math.max(400, totalBudget);
  const active = new Set(turns.map((_, i) => i));
  while (active.size > 0 && remaining > 0) {
    const share = Math.max(1, Math.floor(remaining / active.size));
    let spent = 0;
    for (const i of [...active]) {
      const need = bodies[i]!.length - caps[i]!;
      if (need <= share) { caps[i] += need; spent += need; active.delete(i); }
      else { caps[i] += share; spent += share; }
    }
    remaining -= spent;
    if (spent === 0) break;
  }

  const lines = turns.map((t, i) => {
    const body = bodies[i]!, cap = caps[i]!;
    if (body.length <= cap) return `[${i + 1}] ${t.role.toUpperCase()}: ${body}`;
    const clipped = body.slice(0, Math.max(120, cap - 90)).trimEnd();
    return `[${i + 1}] ${t.role.toUpperCase()}: ${clipped}… [truncated at ${clipped.length}/${body.length} chars; pass turnIndex=${i + 1}, charOffset=${clipped.length} to continue]`;
  });
  return [`Upstream conversation "${sourceId}" (last ${turns.length} substantive turns):`, ...lines].join('\n\n').slice(0, MAX_OUTPUT_CHARS);
}
