/**
 * @fileoverview Pointer and keyboard interactions for the interactive DAG canvas:
 * port wire dragging with magnetic snap, group holster dragging, multi-node drag & group drop,
 * marquee box selection, viewport panning, and keyboard shortcuts (`ADR D14`).
 */
import { NODE_H, NODE_W } from './dag-layout-engine.js';
import { linkNodesWithConfirmation } from '../modals/handoff-mode-modal.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const SNAP_RADIUS = 36;
const EXPAND_MARGIN = 140;
const isAuxNode = (n) => n?.type === 'MemoryADRNode' || n?.type === 'CommitProvenanceNode';

function snapshotHolsters(groups, nodes, posMap) {
  return (groups || []).map((g) => {
    const mem = nodes.filter((n) => n.data?.groupId === g.id && posMap.has(n.id));
    if (!mem.length) return null;
    const xs = mem.map((m) => posMap.get(m.id).x), ys = mem.map((m) => posMap.get(m.id).y);
    return { groupId: g.id, count: mem.length, x0: Math.min(...xs) - 18, y0: Math.min(...ys) - 36, x1: Math.max(...xs) + NODE_W + 18, y1: Math.max(...ys) + NODE_H + 18 };
  }).filter(Boolean);
}

function evalGroupDrag(lead, holsters, items, posMap) {
  const curGid = lead.data?.groupId ?? null;
  const np = posMap.get(lead.id);
  if (!np || !holsters?.length) return { targetGid: curGid, feedback: null };
  const [cx, cy] = [np.x + NODE_W / 2, np.y + NODE_H / 2];
  const other = holsters.find((hl) => hl.groupId !== curGid && cx >= hl.x0 && cx <= hl.x1 && cy >= hl.y0 && cy <= hl.y1);
  if (other) return { targetGid: other.groupId, feedback: { groupId: other.groupId, action: 'add' } };
  if (!curGid) return { targetGid: null, feedback: null };
  const curHl = holsters.find((hl) => hl.groupId === curGid);
  if (!curHl) return { targetGid: curGid, feedback: null };
  if (cx >= curHl.x0 && cx <= curHl.x1 && cy >= curHl.y0 && cy <= curHl.y1) return { targetGid: curGid, feedback: null };
  const dxOut = Math.max(0, curHl.x0 - cx, cx - curHl.x1);
  const dyOut = Math.max(0, curHl.y0 - cy, cy - curHl.y1);
  if (curHl.count <= 1 || Math.hypot(dxOut, dyOut) <= EXPAND_MARGIN) {
    return { targetGid: curGid, feedback: { groupId: curGid, action: 'expand' } };
  }
  return { targetGid: null, feedback: { groupId: curGid, action: 'remove', excludeIds: new Set(items.map((i) => i.node.id)) } };
}

function snapshotItems(nodes, posMap, ids) {
  return ids.map((id) => nodes.find((n) => n.id === id))
    .filter((n) => n && posMap.has(n.id))
    .map((n) => ({ node: n, rawX: n.position?.x ?? 0, rawY: n.position?.y ?? 0, wx: posMap.get(n.id).x, wy: posMap.get(n.id).y }));
}

function findSnapTarget(sourceId, wx, wy, nodes, edges, posMap, scale) {
  let best = null, bestDist = Infinity;
  for (const n of nodes) {
    if (n.id === sourceId || isAuxNode(n) || edges.some((e) => e.source === sourceId && e.target === n.id)) continue;
    const p = posMap.get(n.id);
    if (!p) continue;
    const [tx, ty] = [p.x + NODE_W / 2, p.y], wDist = Math.hypot(tx - wx, ty - wy), sDist = wDist * scale;
    if ((sDist <= SNAP_RADIUS || wDist <= SNAP_RADIUS) && sDist < bestDist) { bestDist = sDist; best = { id: n.id, x: tx, y: ty }; }
  }
  return best;
}

/** Attaches interactive pointer & keyboard handlers to `viewport` and returns a cleanup callback. */
export function attachCanvasInteractions(opts) {
  const { viewport, svg, nodeLayer, ctx, uiState, view, getState, callbacks } = opts;
  let act = null;
  const toWorld = (cx, cy) => { const r = viewport.getBoundingClientRect(); return { x: (cx - r.left - view.panX) / view.scale, y: (cy - r.top - view.panY) / view.scale }; };
  const syncSnap = (targetId) => { for (const el of nodeLayer.querySelectorAll('.dag-port.is-in')) el.classList.toggle('is-snap', el.dataset.nodeId === targetId); };
  const release = (id) => { if (viewport.hasPointerCapture?.(id)) viewport.releasePointerCapture(id); };
  const clearSel = () => { uiState.selectedId = null; uiState.selectedIds.clear(); uiState.selectedEdge = null; };

  viewport.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    const { nodes, edges, groups, posMap } = getState();
    const outPort = ev.target?.closest?.('.dag-port.is-out');
    if (outPort) {
      ev.stopPropagation();
      const sourceNodeId = outPort.dataset.nodeId, srcPos = posMap.get(sourceNodeId);
      if (!srcPos) return;
      const wirePath = document.createElementNS(SVG_NS, 'path');
      for (const [k, v] of [['fill', 'none'], ['stroke', 'var(--mx-ink-1)'], ['stroke-width', 2.2], ['stroke-dasharray', '6 4']]) wirePath.setAttribute(k, String(v));
      svg.appendChild(wirePath);
      act = { kind: 'wire', id: ev.pointerId, sourceNodeId, sx: srcPos.x + NODE_W / 2, sy: srcPos.y + NODE_H, wirePath };
      viewport.setPointerCapture?.(ev.pointerId);
      return;
    }
    const holsterHead = ev.target?.closest?.('.dag-holster-head');
    if (holsterHead) {
      ev.stopPropagation();
      const items = snapshotItems(nodes, posMap, nodes.filter((n) => n.data?.groupId === holsterHead.dataset.groupId).map((n) => n.id));
      if (!items.length) return;
      act = { kind: 'holster', id: ev.pointerId, x: ev.clientX, y: ev.clientY, moved: false, items };
      viewport.setPointerCapture?.(ev.pointerId);
      return;
    }
    const cardEl = ev.target?.closest?.('.dag-node');
    if (cardEl && !ev.target?.closest?.('.dag-port, button, input, select, a')) {
      const nodeId = cardEl.dataset.nodeId;
      const dragIds = uiState.selectedIds.has(nodeId) ? [...uiState.selectedIds] : ev.shiftKey ? [...new Set([...uiState.selectedIds, nodeId])] : [nodeId];
      const items = snapshotItems(nodes, posMap, dragIds);
      if (!items.length) return;
      act = { kind: 'node', id: ev.pointerId, nodeId, x: ev.clientX, y: ev.clientY, shift: ev.shiftKey, moved: false, items, holsters: snapshotHolsters(groups, nodes, posMap) };
      viewport.setPointerCapture?.(ev.pointerId);
      return;
    }
    if (ev.target?.closest?.('.dag-node, .dag-port, .dag-holster-head, button, .dag-float-controls, .dag-edge-pill, .dag-edge-hit, input, select')) return;
    if (uiState.toolMode === 'select' || ev.shiftKey) {
      const r = viewport.getBoundingClientRect(), box = Object.assign(document.createElement('div'), { className: 'dag-marquee' });
      viewport.appendChild(box);
      act = { kind: 'marquee', id: ev.pointerId, x0: ev.clientX - r.left, y0: ev.clientY - r.top, x1: ev.clientX - r.left, y1: ev.clientY - r.top, shift: ev.shiftKey, box };
    } else {
      act = { kind: 'pan', id: ev.pointerId, x: ev.clientX, y: ev.clientY, px: view.panX, py: view.panY, moved: false };
      viewport.classList.add('is-panning');
    }
    viewport.setPointerCapture?.(ev.pointerId);
  });

  let redrawRaf = 0, transformRaf = 0;
  const scheduleRedrawLive = () => {
    if (typeof requestAnimationFrame !== 'function') { callbacks.redrawLive(); return; }
    if (!redrawRaf) redrawRaf = requestAnimationFrame(() => { redrawRaf = 0; callbacks.redrawLive(); });
  };
  const scheduleApplyTransform = () => {
    if (typeof requestAnimationFrame !== 'function') { callbacks.applyTransform(); return; }
    if (!transformRaf) transformRaf = requestAnimationFrame(() => { transformRaf = 0; callbacks.applyTransform(); });
  };

  viewport.addEventListener('pointermove', (ev) => {
    if (!act || ev.pointerId !== act.id) return;
    if (act.kind === 'wire') {
      const { nodes, edges, posMap } = getState(), w = toWorld(ev.clientX, ev.clientY);
      const snap = findSnapTarget(act.sourceNodeId, w.x, w.y, nodes, edges, posMap, view.scale);
      uiState.snapTargetId = snap?.id || null;
      syncSnap(uiState.snapTargetId);
      const [ex, ey] = snap ? [snap.x, snap.y] : [w.x, w.y], dy = Math.max(40, Math.abs(ey - act.sy) * 0.5);
      act.wirePath.setAttribute('d', `M ${act.sx} ${act.sy} C ${act.sx} ${act.sy + dy}, ${ex} ${ey - dy}, ${ex} ${ey}`);
    } else if (act.kind === 'holster' || act.kind === 'node') {
      if (!act.moved && Math.hypot(ev.clientX - act.x, ev.clientY - act.y) > 4) act.moved = true;
      if (!act.moved) return;
      const [dx, dy] = [(ev.clientX - act.x) / view.scale, (ev.clientY - act.y) / view.scale], { posMap } = getState();
      for (const it of act.items) { it.node.position = { x: it.rawX + dx, y: it.rawY + dy }; posMap.set(it.node.id, { x: it.wx + dx, y: it.wy + dy }); }
      if (act.kind === 'node' && act.holsters?.length) {
        uiState.groupDrag = evalGroupDrag(act.items[0].node, act.holsters, act.items, posMap).feedback;
      }
      uiState.autoFit = false;
      scheduleRedrawLive();
    } else if (act.kind === 'marquee') {
      const r = viewport.getBoundingClientRect();
      act.x1 = ev.clientX - r.left; act.y1 = ev.clientY - r.top;
      Object.assign(act.box.style, { left: `${Math.min(act.x0, act.x1)}px`, top: `${Math.min(act.y0, act.y1)}px`, width: `${Math.abs(act.x1 - act.x0)}px`, height: `${Math.abs(act.y1 - act.y0)}px` });
    } else if (act.kind === 'pan') {
      if (!act.moved && Math.hypot(ev.clientX - act.x, ev.clientY - act.y) > 4) act.moved = true;
      view.panX = act.px + (ev.clientX - act.x); view.panY = act.py + (ev.clientY - act.y);
      uiState.autoFit = false;
      scheduleApplyTransform();
    }
  });

  const finish = async (ev, cancelled) => {
    if (!act || ev.pointerId !== act.id) return;
    const cur = act;
    act = null;
    release(ev.pointerId);
    if (cur.kind === 'wire') {
      cur.wirePath.remove();
      const targetId = uiState.snapTargetId; uiState.snapTargetId = null; syncSnap(null);
      if (!cancelled && targetId) {
        try {
          const { nodes, edges } = getState();
          const res = await linkNodesWithConfirmation(ctx, { sourceNodeId: cur.sourceNodeId, targetNodeId: targetId, nodes, edges });
          if (res) { ctx?.showToast?.('Linked conversation nodes'); await callbacks.onRefresh(); }
        } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
      }
    } else if (cur.kind === 'pan') {
      viewport.classList.remove('is-panning');
      if (!cancelled && !cur.moved) { clearSel(); callbacks.onDraw(); }
    } else if (cur.kind === 'marquee') {
      cur.box.remove(); if (cancelled) return;
      const [l, t, w, h] = [Math.min(cur.x0, cur.x1), Math.min(cur.y0, cur.y1), Math.abs(cur.x1 - cur.x0), Math.abs(cur.y1 - cur.y0)];
      uiState.selectedEdge = null;
      if (w > 4 || h > 4) {
        const [wx0, wy0, wx1, wy1] = [(l - view.panX) / view.scale, (t - view.panY) / view.scale, (l + w - view.panX) / view.scale, (t + h - view.panY) / view.scale];
        const { nodes, posMap } = getState(), hits = nodes.filter((n) => { const p = posMap.get(n.id); return p && p.x + NODE_W >= wx0 && p.x <= wx1 && p.y + NODE_H >= wy0 && p.y <= wy1; }).map((n) => n.id);
        uiState.selectedIds = cur.shift ? new Set([...uiState.selectedIds, ...hits]) : new Set(hits);
        uiState.selectedId = hits[0] || [...uiState.selectedIds][0] || null;
      } else if (!cur.shift) clearSel();
      callbacks.onDraw();
    } else if (cancelled) {
      uiState.groupDrag = null;
      const { posMap } = getState();
      for (const it of cur.items) { it.node.position = { x: it.rawX, y: it.rawY }; posMap.set(it.node.id, { x: it.wx, y: it.wy }); }
      callbacks.onDraw();
    } else if (!cur.moved && cur.kind === 'node') {
      uiState.groupDrag = null;
      uiState.selectedEdge = null;
      if (cur.shift) {
        if (uiState.selectedIds.has(cur.nodeId)) uiState.selectedIds.delete(cur.nodeId); else uiState.selectedIds.add(cur.nodeId);
        uiState.selectedId = uiState.selectedIds.has(cur.nodeId) ? cur.nodeId : ([...uiState.selectedIds][0] || null);
      } else { uiState.selectedIds = new Set([cur.nodeId]); uiState.selectedId = cur.nodeId; }
      callbacks.onDraw();
    } else if (cur.moved) {
      uiState.groupDrag = null;
      const positions = Object.fromEntries(cur.items.map((it) => [it.node.id, { x: Math.round(it.node.position.x), y: Math.round(it.node.position.y) }]));
      try {
        await ctx.invokeIpc('conversation:saveLayout', { positions });
        if (cur.kind === 'node' && cur.items.length >= 1) {
          const nextGid = evalGroupDrag(cur.items[0].node, cur.holsters, cur.items, getState().posMap).targetGid;
          const changed = cur.items.filter((it) => nextGid !== (it.node.data?.groupId ?? null));
          if (changed.length) {
            await Promise.all(changed.map((it) => ctx.invokeIpc('conversation:updateNode', { nodeId: it.node.id, groupId: nextGid })));
            for (const it of changed) if (it.node.data) it.node.data.groupId = nextGid;
            await callbacks.onRefresh(); return;
          }
        }
      } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
      callbacks.onDraw();
    }
  };

  viewport.addEventListener('pointerup', (ev) => { void finish(ev, false); });
  viewport.addEventListener('pointercancel', (ev) => { void finish(ev, true); });
  const onKeyDown = (ev) => {
    if (!viewport.isConnected) { window.removeEventListener('keydown', onKeyDown); return; }
    if (document.querySelector('#modal-root .modal-backdrop') || ['INPUT', 'TEXTAREA', 'SELECT'].includes(ev.target?.tagName) || ev.target?.isContentEditable) return;
    if (ev.key === 'Enter' && uiState.selectedId) { const node = getState().nodes.find((n) => n.id === uiState.selectedId); if (node) { ev.preventDefault(); callbacks.onOpenHarness?.(node); } }
    else if ((ev.key === 'Delete' || ev.key === 'Backspace') && uiState.selectedEdge) { ev.preventDefault(); void callbacks.onUnlinkEdge?.(uiState.selectedEdge); }
  };
  window.addEventListener('keydown', onKeyDown);
  return () => { window.removeEventListener('keydown', onKeyDown); };
}
