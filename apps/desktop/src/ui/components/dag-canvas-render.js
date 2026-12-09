/** @fileoverview DAG canvas graph filtering, group holster frame rendering, and SVG edge/overlay rendering helpers. */
import { mk } from './dag-workbench-drawer.js';
import { NODE_H, NODE_W } from './dag-layout-engine.js';
import { buildColorPillPicker } from './dag-color-picker.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const GROUP_COL = { gemini: 'var(--mx-prov-gemini)', anthropic: 'var(--mx-prov-anthropic)', openai: 'var(--mx-prov-openai)', openrouter: 'var(--mx-prov-open)', groq: 'var(--mx-grp-3)', deepseek: 'var(--mx-grp-1)', xai: 'var(--mx-grp-5)', mistral: 'var(--mx-grp-3)', together: 'var(--mx-grp-2)', cerebras: 'var(--mx-grp-6)', ollama: 'var(--mx-prov-local)', amber: 'var(--mx-grp-3)', emerald: 'var(--mx-grp-2)', violet: 'var(--mx-grp-4)', cyan: 'var(--mx-grp-5)', sky: 'var(--mx-grp-1)', rose: 'var(--mx-grp-6)', indigo: 'var(--mx-grp-1)' };
const isAuxNode = (n) => n?.type === 'MemoryADRNode' || n?.type === 'CommitProvenanceNode';

/** Creates an SVG namespace element with attributes and optional text content. */
export const mkSvg = (tag, attrs, text) => {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return text !== undefined ? Object.assign(el, { textContent: String(text) }) : el;
};

/** Filters graph nodes and bridges transitive edges across hidden intermediate nodes. */
export function filterGraph(graph, uiState) {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const primary = graph.nodes.filter((n) => !isAuxNode(n) && (!uiState.hideCompleted || n.data?.status !== 'COMPLETED') && (uiState.provider === 'all' || n.data?.provider === uiState.provider) && (uiState.group === 'all' || n.data?.groupId === uiState.group));
  const kept = new Set(primary.map((n) => n.id));
  const out = new Map();
  for (const e of graph.edges) { const l = out.get(e.source) || []; l.push(e); out.set(e.source, l); }
  const edges = [], seen = new Set();
  const pushEdge = (e) => { const k = `${e.source}->${e.target}:${e.edgeKind}`; if (!seen.has(k) && e.source !== e.target) { seen.add(k); edges.push(e); } };
  for (const e of graph.edges) {
    if (!kept.has(e.source)) continue;
    if (kept.has(e.target) || isAuxNode(byId.get(e.target))) { pushEdge(e); continue; }
    const vis = new Set([e.target]), q = [e.target];
    for (let i = 0; i < q.length; i += 1) {
      for (const ne of out.get(q[i]) || []) {
        if (kept.has(ne.target)) pushEdge({ ...e, id: `br-${e.source}-${ne.target}-${e.edgeKind}`, target: ne.target, dashed: true });
        else if (!vis.has(ne.target) && !isAuxNode(byId.get(ne.target))) { vis.add(ne.target); q.push(ne.target); }
      }
    }
  }
  const linked = new Set(edges.flatMap((e) => [e.source, e.target]));
  const nodes = graph.nodes.filter((n) => kept.has(n.id) || (isAuxNode(n) && linked.has(n.id)));
  const finalIds = new Set(nodes.map((n) => n.id));
  return { nodes, edges: edges.filter((e) => finalIds.has(e.source) && finalIds.has(e.target)) };
}

const COLOR_OPTS = [['amber', 'Amber'], ['emerald', 'Emerald'], ['cyan', 'Cyan'], ['violet', 'Violet'], ['rose', 'Rose']];

const DRAG_HINT_TEXT = { add: '+ Add', expand: 'Expanding', remove: 'Release to remove' };

/** Renders dashed group holster frames around visible member nodes. */
export function renderGroupFrames(layer, groups, nodes, posMap, onUpdateGroup, dragFeedback = null) {
  layer.replaceChildren();
  for (const group of groups || []) {
    const rawMembers = nodes.filter((n) => n.data?.groupId === group.id && posMap.has(n.id));
    if (!rawMembers.length) continue;
    const isDragTarget = dragFeedback?.groupId === group.id;
    const members = isDragTarget && dragFeedback.action === 'remove' && dragFeedback.excludeIds?.size
      ? (rawMembers.filter((m) => !dragFeedback.excludeIds.has(m.id)).length ? rawMembers.filter((m) => !dragFeedback.excludeIds.has(m.id)) : rawMembers)
      : rawMembers;
    const xs = members.map((m) => posMap.get(m.id).x), ys = members.map((m) => posMap.get(m.id).y);
    const [x0, y0, x1, y1] = [Math.min(...xs) - 18, Math.min(...ys) - 36, Math.max(...xs) + NODE_W + 18, Math.max(...ys) + NODE_H + 18];
    const col = GROUP_COL[group.color] || 'var(--mx-grp-3)';
    const frame = mk('div', 'dag-group-frame', null, { position: 'absolute', left: `${x0}px`, top: `${y0}px`, width: `${x1 - x0}px`, height: `${y1 - y0}px`, border: `2px dashed ${col}CC`, background: 'var(--mx-panel)', borderRadius: '14px', pointerEvents: 'none', boxSizing: 'border-box', boxShadow: `0 0 16px ${col}24, inset 0 1px 0 color-mix(in srgb, var(--mx-ink-1) 6%, transparent)` });
    frame.dataset.groupId = group.id;
    if (isDragTarget) frame.dataset.dragState = dragFeedback.action;
    const head = mk('div', 'dag-holster-head mono', null, { position: 'absolute', left: '12px', top: '-14px', padding: '2px 8px', borderRadius: '999px', fontSize: '10px', fontWeight: 600, color: col, background: 'var(--mx-panel)', border: `1px solid ${col}88`, pointerEvents: 'auto', userSelect: 'none', display: 'inline-flex', alignItems: 'center', gap: '6px' });
    head.dataset.groupId = group.id;
    const picker = buildColorPillPicker({ value: group.color || 'amber', onChange: (color) => onUpdateGroup?.({ id: group.id, name: group.name, color }) });
    const nameSpan = mk('span', null, `${group.name} · ${members.length}`);
    const editBtn = mk('button', null, 'Edit', { background: 'transparent', border: 'none', color: col, cursor: 'pointer', padding: '0 2px', fontSize: '11px', lineHeight: '1', opacity: '0.85' });
    editBtn.type = 'button'; editBtn.title = 'Rename group';
    const startRename = (ev) => {
      ev.stopPropagation();
      const inp = mk('input', null, null, { width: '110px', background: 'var(--mx-canvas)', color: 'var(--mx-ink-1)', border: `1px solid ${col}`, borderRadius: '4px', fontSize: '10px', padding: '1px 5px', fontFamily: 'var(--mx-font-mono)' });
      inp.value = group.name;
      let done = false;
      const commit = () => { if (done) return; done = true; const next = inp.value.trim(); if (next && next !== group.name) onUpdateGroup?.({ id: group.id, name: next, color: group.color }); else inp.replaceWith(nameSpan); };
      inp.addEventListener('pointerdown', (e) => e.stopPropagation());
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); commit(); } else if (e.key === 'Escape') { done = true; inp.replaceWith(nameSpan); } });
      inp.addEventListener('blur', commit);
      nameSpan.replaceWith(inp); inp.focus(); inp.select();
    };
    editBtn.addEventListener('pointerdown', (ev) => ev.stopPropagation());
    editBtn.addEventListener('click', startRename);
    nameSpan.addEventListener('dblclick', startRename);
    head.append(picker.el, nameSpan, editBtn);
    if (isDragTarget && DRAG_HINT_TEXT[dragFeedback.action]) {
      head.append(mk('span', `dag-holster-hint is-${dragFeedback.action}`, DRAG_HINT_TEXT[dragFeedback.action]));
    }
    frame.appendChild(head);
    layer.appendChild(frame);
  }
}

/** Renders Bezier SVG edges, hit targets, midpoint badges, and selected-edge unlink pills. */
export function renderEdges(svg, edgeOverlay, edges, posMap, uiState, onSelectEdge, onUnlinkEdge) {
  svg.replaceChildren();
  edgeOverlay.replaceChildren();
  for (const edge of edges) {
    const [src, dst] = [posMap.get(edge.source), posMap.get(edge.target)];
    if (!src || !dst) continue;
    const [sx, sy, tx, ty] = [src.x + NODE_W / 2, src.y + NODE_H, dst.x + NODE_W / 2, dst.y];
    const dy = Math.max(44, Math.abs(ty - sy) * 0.5);
    const d = `M ${sx} ${sy} C ${sx} ${sy + dy}, ${tx} ${ty - dy}, ${tx} ${ty}`;
    const isSel = uiState.selectedEdge?.source === edge.source && uiState.selectedEdge?.target === edge.target && uiState.selectedEdge?.edgeKind === edge.edgeKind;
    const isHot = edge.edgeKind === 'HOT_SWAP_HANDOFF' || edge.edgeKind === 'HOT_SWAP', isMem = edge.edgeKind === 'MEMORY_ANCHOR';
    const edgeBase = 'var(--mx-edge, var(--mx-line-strong))';
    const stroke = isSel ? 'var(--mx-ink-1)' : isHot ? edgeBase : isMem ? 'var(--mx-prov-open)' : edge.edgeKind === 'ARENA_FORK' ? 'var(--mx-prov-gemini)' : edgeBase;
    if (isHot || isSel) svg.appendChild(mkSvg('path', { d, fill: 'none', stroke: `color-mix(in srgb, ${isSel ? 'var(--mx-ink-1)' : edgeBase} 22%, transparent)`, 'stroke-width': 7 }));
    svg.appendChild(mkSvg('path', { d, fill: 'none', stroke, 'stroke-width': isSel ? 2.5 : isHot ? 2 : 1.6, 'stroke-dasharray': isHot ? '6 4' : isMem ? '2 4' : edge.dashed ? '5 4' : 'none' }));
    const hit = mkSvg('path', { d, class: 'dag-edge-hit' });
    hit.addEventListener('pointerdown', (ev) => ev.stopPropagation());
    hit.addEventListener('click', (ev) => { ev.stopPropagation(); onSelectEdge(edge); });
    svg.appendChild(hit);
    const [mx, my] = [(sx + tx) / 2, (sy + ty) / 2];
    if (isHot) svg.append(mkSvg('circle', { cx: mx, cy: my, r: 9, fill: 'var(--mx-panel)', stroke: 'var(--mx-ink-1)', 'stroke-width': 1.2 }));
    else if (isMem) svg.append(mkSvg('circle', { cx: mx - 4, cy: my, r: 3.5, fill: 'var(--mx-prov-open)' }), mkSvg('circle', { cx: mx + 4, cy: my, r: 3.5, fill: 'var(--mx-ink-1)' }));
    if (isSel) {
      const pill = mk('button', 'dag-edge-pill', 'Unlink ×', { position: 'absolute', left: `${mx}px`, top: `${my}px`, transform: 'translate(-50%, -50%)', pointerEvents: 'auto' }, { type: 'button', onpointerdown: (ev) => ev.stopPropagation(), onclick: (ev) => { ev.stopPropagation(); void onUnlinkEdge(edge); } });
      edgeOverlay.appendChild(pill);
    }
  }
}
