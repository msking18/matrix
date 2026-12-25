/**
 * @fileoverview Client-side DAG auto-layout engine (`topology`, `phase`, `group`, `chronological`,
 * `provider`, `reset`) and collision-free child node spawn positioning (`ADR D14`).
 */

export const NODE_W = 288;
export const NODE_H = 156;

const PHASE_X = { DESIGN: 0, PLAN: 350, EXECUTE: 700, REVIEW: 1050 };
const LANE_ORDER = ['gemini', 'anthropic', 'openai', 'openrouter', 'groq', 'deepseek', 'xai', 'mistral', 'together', 'cerebras', 'ollama', 'other'];
const LOCAL_PROVS = new Set(['ollama', 'lm-studio', 'llama-cpp', 'vllm']);
const isAux = (n) => n?.type === 'MemoryADRNode' || n?.type === 'CommitProvenanceNode';

function layoutTopology(nodes, edges) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const children = new Map(nodes.map((n) => [n.id, []])), inDeg = new Map(nodes.map((n) => [n.id, 0]));
  for (const e of edges) {
    const list = children.get(e.source);
    if (list && inDeg.has(e.target) && e.source !== e.target && !list.includes(e.target)) {
      list.push(e.target);
      inDeg.set(e.target, (inDeg.get(e.target) || 0) + 1);
    }
  }

  const depthOf = new Map(), q = [];
  const enqueue = (id, d) => { if (!depthOf.has(id)) { depthOf.set(id, d); q.push(id); } };
  const drain = () => {
    for (let i = 0; i < q.length; i += 1) {
      const nextD = (depthOf.get(q[i]) || 0) + 1;
      for (const ch of children.get(q[i]) || []) enqueue(ch, nextD);
    }
  };
  for (const n of nodes) if (n.data?.isRoot || !(inDeg.get(n.id) || 0)) enqueue(n.id, 0);
  drain();
  for (const n of nodes) if (!depthOf.has(n.id)) { enqueue(n.id, 0); drain(); }

  const tiers = new Map();
  for (const n of nodes) {
    const d = depthOf.get(n.id) || 0;
    const list = tiers.get(d) || [];
    list.push(n);
    tiers.set(d, list);
  }
  const out = {};
  for (const [depth, tier] of tiers) {
    const off = (tier.length - 1) / 2;
    tier.forEach((n, i) => {
      if (byId.has(n.id)) out[n.id] = { x: Math.round((i - off) * (NODE_W + 52)), y: depth * (NODE_H + 66) };
    });
  }
  return out;
}

function layoutPhase(nodes) {
  const colX = new Map(Object.entries(PHASE_X));
  const counts = new Map();
  let customIdx = 0;
  const out = {};
  for (const n of nodes) {
    const raw = String(n.data?.phase || 'DESIGN').trim().toUpperCase();
    const p = raw || 'DESIGN';
    if (!colX.has(p)) { colX.set(p, 1400 + customIdx * 350); customIdx += 1; }
    const row = counts.get(p) ?? 0;
    out[n.id] = { x: colX.get(p), y: row * (NODE_H + 52) };
    counts.set(p, row + 1);
  }
  return out;
}

function layoutGroup(nodes, groups) {
  const buckets = new Map();
  for (const n of nodes) {
    const k = n.data?.groupId || '__ungrouped__', arr = buckets.get(k) || [];
    arr.push(n);
    buckets.set(k, arr);
  }
  const order = [];
  for (const g of groups || []) if (buckets.has(g.id)) order.push(g.id);
  for (const k of buckets.keys()) if (k !== '__ungrouped__' && !order.includes(k)) order.push(k);
  if (buckets.has('__ungrouped__')) order.push('__ungrouped__');

  const out = {}, [DX, DY, GAP_X, GAP_Y, MAX_W] = [NODE_W + 48, NODE_H + 56, 96, 96, 1320];
  let [curX, curY, rowH] = [0, 0, 0];
  for (const key of order) {
    const members = buckets.get(key) || [];
    const cols = Math.min(2, Math.max(1, Math.ceil(Math.sqrt(members.length)))), rows = Math.ceil(members.length / cols);
    const boxW = cols * DX - 48, boxH = rows * DY - 56;
    if (curX > 0 && curX + boxW > MAX_W) { curX = 0; curY += rowH + GAP_Y; rowH = 0; }
    members.forEach((m, i) => { out[m.id] = { x: Math.round(curX + (i % cols) * DX), y: Math.round(curY + Math.floor(i / cols) * DY) }; });
    curX += boxW + GAP_X;
    rowH = Math.max(rowH, boxH);
  }
  return out;
}

function layoutChronological(nodes) {
  const ordered = nodes
    .map((n, idx) => ({ n, idx, root: n.data?.isRoot ? 0 : 1, ts: String(n.data?.createdAt || '') }))
    .sort((a, b) => a.root - b.root || (a.ts && b.ts ? a.ts.localeCompare(b.ts) : 0) || a.idx - b.idx);
  const out = {};
  ordered.forEach((item, i) => { out[item.n.id] = { x: (i % 4) * (NODE_W + 52), y: Math.floor(i / 4) * (NODE_H + 56) }; });
  return out;
}

function layoutProvider(nodes) {
  const lanes = new Map(LANE_ORDER.map((l) => [l, []]));
  for (const n of nodes) {
    const p = String(n.data?.provider || '').toLowerCase();
    lanes.get(LANE_ORDER.includes(p) ? p : LOCAL_PROVS.has(p) ? 'ollama' : 'other').push(n);
  }
  const out = {};
  let laneY = 0;
  for (const key of LANE_ORDER) {
    const members = lanes.get(key) || [];
    if (!members.length) continue;
    members.forEach((m, i) => { out[m.id] = { x: (i % 4) * (NODE_W + 52), y: laneY + Math.floor(i / 4) * (NODE_H + 52) }; });
    laneY += Math.ceil(members.length / 4) * (NODE_H + 52) + 48;
  }
  return out;
}

/**
 * Computes raw graph coordinates for all primary nodes using the requested auto-layout algorithm.
 * @param {'topology'|'reset'|'phase'|'group'|'chronological'|'provider'} mode Layout mode identifier.
 * @param {{ nodes?: any[], edges?: any[], groups?: any[] }} graph Feature graph snapshot.
 * @returns {Record<string, { x: number; y: number }>} Map of node ID to raw `{ x, y }` graph position.
 */
export function computeNodeLayout(mode, graph) {
  const allNodes = Array.isArray(graph?.nodes) ? graph.nodes : [], edges = Array.isArray(graph?.edges) ? graph.edges : [];
  const primary = allNodes.filter((n) => !isAux(n));
  if (!primary.length) return {};

  const out = mode === 'phase' ? layoutPhase(primary)
    : mode === 'group' ? layoutGroup(primary, graph?.groups || [])
      : mode === 'chronological' ? layoutChronological(primary)
        : mode === 'provider' ? layoutProvider(primary)
          : layoutTopology(primary, edges);

  const auxCounts = new Map();
  for (const aux of allNodes) {
    if (!isAux(aux) || out[aux.id]) continue;
    const edge = edges.find((e) => (e.target === aux.id && out[e.source]) || (e.source === aux.id && out[e.target]));
    const anchorId = edge ? (out[edge.source] ? edge.source : edge.target) : primary[0].id;
    const base = out[anchorId] || { x: 0, y: 0 }, k = auxCounts.get(anchorId) || 0;
    auxCounts.set(anchorId, k + 1);
    out[aux.id] = { x: base.x + NODE_W + 40, y: base.y + k * (NODE_H + 28) };
  }
  return out;
}

/** Computes a collision-free spawn position below `parentNode` (`+328px` X offset per occupied slot). */
export function computeChildSpawnPos(parentNode, existingNodes) {
  const nodes = Array.isArray(existingNodes) ? existingNodes : [];
  const px = Number(parentNode?.position?.x ?? 0), py = Number(parentNode?.position?.y ?? 0);
  const y = parentNode ? py + NODE_H + 66 : 0;
  let x = px;
  const collides = (cx, cy) => nodes.some((n) => Math.abs((n?.position?.x ?? 0) - cx) < NODE_W + 24 && Math.abs((n?.position?.y ?? 0) - cy) < NODE_H + 24);
  for (let step = 0; step < 32 && collides(x, y); step += 1) x += NODE_W + 40;
  return { x: Math.round(x), y: Math.round(y) };
}
