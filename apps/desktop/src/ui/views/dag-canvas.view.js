/**
 * @fileoverview Interactive Full-Viewport Project Conversation Graph Canvas (`ADR D14`)
 * with Warm Obsidian Glass nodes, drag-to-connect ports, group holsters, auto-layout, and marquee selection.
 */
import { addOpts, mk } from '../components/dag/dag-workbench-drawer.js';
import { openCreateConversationModal, openGroupManagerModal, openLinkConversationsModal } from '../components/dag/dag-graph-modals.js';
import { promptArchiveNode, promptDeleteNode } from '../components/modals/confirm-modal.js';
import { openAutomationsModal } from '../components/automations/automations-modal.js';
import { openImportConversationsModal } from '../components/modals/import-conversations-modal.js';
import { computeChildSpawnPos, computeNodeLayout, NODE_H, NODE_W } from '../components/dag/dag-layout-engine.js';
import { buildDagToolbar } from '../components/dag/dag-canvas-toolbar.js';
import { accentOf, renderNodeCards } from '../components/dag/dag-node-card.js';
import { attachCanvasInteractions } from '../components/dag/dag-canvas-interactions.js';
import { buildDagSelectionBar } from '../components/dag/dag-selection-bar.js';
import { filterGraph, mkSvg, renderEdges, renderGroupFrames } from '../components/dag/dag-canvas-render.js';

const PAD = 48;
const mkBtn = (cls, text, onclick, aria) => { const b = mk('button', cls, text, null, { type: 'button', onclick }); if (aria) b.setAttribute('aria-label', aria); return b; };

/** Mounts the interactive Full-Viewport Project Conversation Graph Canvas (`ADR D14`). */
export async function mountDagCanvasView(container, ctx) {
  container.replaceChildren();
  if (!ctx?.state?.workspaceDir) {
    const card = mk('div', 'card empty-state', null, { margin: 'auto', maxWidth: '460px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '12px', padding: '24px', textAlign: 'center' });
    card.append(mk('div', 'secondary', 'No project workspace open — Open or create a project from Launchpad to view its Conversation Graph.'), mkBtn('btn btn-primary', '← Open Project in Launchpad', () => void ctx?.switchView?.('launchpad')));
    container.appendChild(card); return;
  }
  const selInit = ctx?.state?.highlightedNodeId || null;
  const uiState = { toolMode: 'pan', zoomMode: 'MICRO', hideCompleted: false, group: 'all', provider: 'all', search: '', selectedId: selInit, selectedIds: new Set(selInit ? [selInit] : []), selectedEdge: null, snapTargetId: null, highlightedId: selInit, autoFit: true };
  const view = { panX: 0, panY: 0, scale: 1, w: 760, h: 520, originX: 0, originY: 0, hasOrigin: false };
  let lastGraph = { projectId: '', nodes: [], edges: [], groups: [] };
  let visible = { nodes: [], edges: [] }, posMap = new Map(), selBar = null;

  const root = mk('div', 'view-stack', null, { display: 'flex', flexDirection: 'column', gap: '10px', height: '100%' }), viewport = mk('div', 'dag-viewport', null, { touchAction: 'none' }), panLayer = mk('div', 'dag-pan'), world = mk('div', 'dag-world');
  const groupLayer = mk('div', null, null, { position: 'absolute', inset: '0', pointerEvents: 'none' }), nodeLayer = mk('div', null, null, { position: 'absolute', inset: '0', pointerEvents: 'none' }), edgeOverlay = mk('div', null, null, { position: 'absolute', inset: '0', pointerEvents: 'none', zIndex: '9' });
  const svg = mkSvg('svg', { width: 760, height: 520 }); Object.assign(svg.style, { position: 'absolute', inset: '0', pointerEvents: 'none' });
  const emptyEl = mk('div', 'empty-state muted', null, { position: 'absolute', left: '50%', top: '50%', transform: 'translate(-50%,-50%)', display: 'none', flexDirection: 'column', alignItems: 'center', gap: '10px', pointerEvents: 'auto', zIndex: '10' });
  emptyEl.append(mk('span', null, 'No conversation nodes match the active filters.'), mkBtn('btn btn-sm btn-primary', '+ New Design Node', async () => {
    try { const res = await ctx.invokeIpc('conversation:createNode', { title: 'Design Root', phase: 'DESIGN', parentNodeId: null, provider: ctx?.state?.activeProvider || 'gemini', modelId: ctx?.state?.activeModelId, apiKeyId: ctx?.state?.activeApiKeyId ?? null }); if (res?.node?.id) { uiState.selectedId = res.node.id; uiState.selectedIds = new Set([res.node.id]); await ctx?.refreshWorkspaceHealth?.(); await refresh(); await ctx?.openNodeHarness?.(res.node.id); } } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
  }, 'Create new design root node'));

  const minimap = mk('div', 'dag-minimap'), mmHead = mk('div', 'mono muted', null, { display: 'flex', justifyContent: 'space-between', fontSize: '8.5px', marginBottom: '4px' });
  const mmPlot = mk('div', null, null, { position: 'relative', width: '100%', height: '62px', borderRadius: '6px', background: 'var(--mx-panel)', border: '1px solid color-mix(in srgb, var(--mx-ink-1) 6%, transparent)', overflow: 'hidden' });
  const mmViewBox = mk('div', null, null, { position: 'absolute', border: '1px solid var(--mx-line-strong)', background: 'color-mix(in srgb, var(--mx-ink-1) 8%, transparent)', borderRadius: '3px', pointerEvents: 'none' });
  mmHead.append(mk('span', null, 'MINI-MAP'), mk('span', null, 'VIEWPORT', { color: 'var(--mx-ink-1)', fontWeight: 600 })); minimap.append(mmHead, mmPlot);

  const updateMinimapBox = () => { const [vw, vh, mw, mh] = [viewport.clientWidth || 760, viewport.clientHeight || 520, 138, 62]; const [sx, sy] = [mw / Math.max(1, view.w), mh / Math.max(1, view.h)], [x, y] = [Math.max(0, (-view.panX / view.scale) * sx), Math.max(0, (-view.panY / view.scale) * sy)]; Object.assign(mmViewBox.style, { left: `${x}px`, top: `${y}px`, width: `${Math.min(mw - x, (vw / view.scale) * sx)}px`, height: `${Math.min(mh - y, (vh / view.scale) * sy)}px` }); };
  const paintMinimapDots = () => mmPlot.replaceChildren(mmViewBox, ...visible.nodes.map((n) => { const p = posMap.get(n.id); return mk('div', null, null, { position: 'absolute', left: `${(p.x / Math.max(1, view.w)) * 138}px`, top: `${(p.y / Math.max(1, view.h)) * 62}px`, width: `${Math.max(6, (NODE_W / Math.max(1, view.w)) * 138)}px`, height: `${Math.max(4, (NODE_H / Math.max(1, view.h)) * 62)}px`, borderRadius: '2px', background: n.id === uiState.selectedId ? 'var(--mx-ink-1)' : accentOf(n.data), opacity: n.id === uiState.selectedId ? '1' : '0.68' }); }));
  const applyTransform = () => { panLayer.style.transform = `translate(${Math.round(view.panX)}px, ${Math.round(view.panY)}px)`; world.style.zoom = String(view.scale); zPill.textContent = `${Math.round(view.scale * 100)}%`; updateMinimapBox(); };
  const fitToView = () => { const [vw, vh] = [viewport.clientWidth || 760, viewport.clientHeight || 520]; view.scale = Math.min(1, Math.max(0.25, Math.min((vw - 24) / view.w, (vh - 24) / view.h))); view.panX = Math.round((vw - view.w * view.scale) / 2); view.panY = Math.round((vh - view.h * view.scale) / 2); applyTransform(); };
  const zoomAt = (next, cx, cy) => { const s = Math.min(2.2, Math.max(0.25, next)), k = s / view.scale; view.panX = cx - (cx - view.panX) * k; view.panY = cy - (cy - view.panY) * k; view.scale = s; uiState.autoFit = false; applyTransform(); };

  const floatBar = mk('div', 'dag-float-controls'), zPill = mk('span', 'mono muted', '100%', { fontSize: '11px', minWidth: '40px', textAlign: 'center' });
  floatBar.append(mkBtn('btn btn-sm btn-ghost', '−', () => zoomAt(view.scale / 1.18, (viewport.clientWidth || 760) / 2, (viewport.clientHeight || 520) / 2), 'Zoom out'), zPill, mkBtn('btn btn-sm btn-ghost', '+', () => zoomAt(view.scale * 1.18, (viewport.clientWidth || 760) / 2, (viewport.clientHeight || 520) / 2), 'Zoom in'), mkBtn('btn btn-sm', 'Fit', () => { uiState.autoFit = true; fitToView(); }, 'Fit to view'));
  const onArchiveNode = (node) => promptArchiveNode(ctx, node, refresh);
  const onDeleteNode = (node) => promptDeleteNode(ctx, node, refresh);
  const onToggleComplete = async (node) => {
    const next = node.data?.status === 'COMPLETED' ? 'IDLE' : 'COMPLETED';
    try {
      await ctx.invokeIpc('conversation:updateNode', { nodeId: node.id, status: next });
      ctx?.showToast?.(next === 'COMPLETED' ? 'Conversation marked completed' : 'Conversation reopened');
      await refresh();
    } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
  };
  const onOpenHarness = (node) => { ctx?.setSelectedNodeInfo?.({ id: node.id, label: node.data?.label || node.id, phase: node.data?.phase, provider: node.data?.provider, modelId: node.data?.modelId }); void ctx?.openNodeHarness?.(node.id); };
  const onUnlinkEdge = async (edge) => { await ctx.invokeIpc('conversation:unlinkNodes', { sourceNodeId: edge.source, targetNodeId: edge.target }); uiState.selectedEdge = null; ctx?.showToast?.('Unlinked conversation edge'); await refresh(); };
  const onSelectEdge = (edge) => { uiState.selectedEdge = { source: edge.source, target: edge.target, edgeKind: edge.edgeKind }; draw(); };
  const onQuickAdd = async (parentNode) => {
    try {
      if (parentNode.data?.readOnly) {
        const res = await ctx.invokeIpc('conversation:forkNode', { sourceNodeId: parentNode.id });
        await ctx.invokeIpc('conversation:saveLayout', { positions: { [res.node.id]: computeChildSpawnPos(parentNode, lastGraph.nodes || []) } });
        uiState.selectedId = res.node.id; uiState.selectedIds = new Set([res.node.id]);
        ctx?.showToast?.(`Forked "${res.node.title || parentNode.data?.label || parentNode.id}"`);
        await ctx?.openNodeHarness?.(res.node.id);
        return;
      }
      const nextPhase = parentNode.data?.phase === 'DESIGN' ? 'PLAN' : 'EXECUTE';
      const title = `${parentNode.data?.label || parentNode.id} · Branch ${(lastGraph.nodes || []).length}`;
      const res = await ctx.invokeIpc('conversation:createNode', { title, phase: nextPhase, groupId: parentNode.data?.groupId || null, parentNodeId: parentNode.id, provider: parentNode.data?.provider || ctx?.state?.activeProvider || 'gemini', modelId: parentNode.data?.modelId || ctx?.state?.activeModelId, apiKeyId: parentNode.data?.activeApiKeyId ?? ctx?.state?.activeApiKeyId ?? null, isTemporary: Boolean(parentNode.data?.isTemporary) });
      await ctx.invokeIpc('conversation:saveLayout', { positions: { [res.node.id]: computeChildSpawnPos(parentNode, lastGraph.nodes || []) } });
      uiState.selectedId = res.node.id; uiState.selectedIds = new Set([res.node.id]); ctx?.showToast?.(`Created "${title}"`);
      await ctx?.openNodeHarness?.(res.node.id);
    } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
  };
  const onSortLayout = async (mode) => { const positions = computeNodeLayout(mode, lastGraph); await ctx.invokeIpc('conversation:saveLayout', { positions, reset: mode === 'reset' }); if (mode === 'reset') { uiState.autoFit = true; await refresh(); return; } for (const n of lastGraph.nodes || []) if (positions[n.id]) n.position = { ...positions[n.id] }; uiState.autoFit = true; draw(); };

  const measureSizes = () => {
    const sizes = new Map();
    for (const el of nodeLayer.querySelectorAll('.dag-node')) {
      const id = el.dataset?.nodeId;
      if (id && el.offsetWidth > 0 && el.offsetHeight > 0) sizes.set(id, { w: el.offsetWidth, h: el.offsetHeight });
    }
    return sizes;
  };
  const redrawLive = () => {
    for (const el of nodeLayer.querySelectorAll('.dag-node')) { const p = posMap.get(el.dataset.nodeId); if (p) { el.style.left = `${p.x}px`; el.style.top = `${p.y}px`; } }
    const sizeMap = measureSizes();
    renderGroupFrames(groupLayer, lastGraph.groups || [], visible.nodes, posMap, async (patch) => {
      try { await ctx.invokeIpc('conversation:upsertGroup', patch); await refresh(); }
      catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
    }, uiState.groupDrag, sizeMap);
    renderEdges(svg, edgeOverlay, visible.edges, posMap, uiState, onSelectEdge, onUnlinkEdge, sizeMap);
    paintMinimapDots();
  };
  const draw = () => {
    visible = filterGraph(lastGraph, uiState);
    const [xs, ys] = [visible.nodes.map((n) => n.position?.x ?? 0), visible.nodes.map((n) => n.position?.y ?? 0)];
    const [minX, maxX, minY, maxY] = [xs.length ? Math.min(...xs) : 0, xs.length ? Math.max(...xs) : 0, ys.length ? Math.min(...ys) : 0, ys.length ? Math.max(...ys) : 0];
    if (!uiState.autoFit && view.hasOrigin) { view.panX += (minX - view.originX) * view.scale; view.panY += (minY - view.originY) * view.scale; }
    Object.assign(view, { originX: minX, originY: minY, hasOrigin: true, w: visible.nodes.length ? (maxX - minX + NODE_W + PAD * 2) : 480, h: visible.nodes.length ? (maxY - minY + NODE_H + PAD * 2) : 320 });
    Object.assign(world.style, { width: `${view.w}px`, height: `${view.h}px` });
    svg.setAttribute('width', String(view.w)); svg.setAttribute('height', String(view.h));
    posMap = new Map(visible.nodes.map((n) => [n.id, { x: (n.position?.x ?? 0) - minX + PAD, y: (n.position?.y ?? 0) - minY + PAD }]));
    renderNodeCards(nodeLayer, visible.nodes, posMap, uiState, { onQuickAdd, onOpenHarness, onToggleComplete, onArchiveNode, onDeleteNode });
    for (const el of nodeLayer.children) el.style.pointerEvents = 'auto';
    const sizeMap = measureSizes();
    renderGroupFrames(groupLayer, lastGraph.groups || [], visible.nodes, posMap, async (patch) => {
      try { await ctx.invokeIpc('conversation:upsertGroup', patch); await refresh(); }
      catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
    }, uiState.groupDrag, sizeMap);
    renderEdges(svg, edgeOverlay, visible.edges, posMap, uiState, onSelectEdge, onUnlinkEdge, sizeMap);
    paintMinimapDots(); emptyEl.style.display = visible.nodes.length ? 'none' : 'flex';
    const sel = visible.nodes.find((n) => n.id === uiState.selectedId) || null;
    ctx?.setSelectedNodeInfo?.(sel ? { id: sel.id, label: sel.data?.label || sel.id, phase: sel.data?.phase, provider: sel.data?.provider, modelId: sel.data?.modelId } : null);
    if (uiState.autoFit) fitToView(); else applyTransform();
    tb.statusLbl.textContent = `${visible.nodes.length} nodes · ${visible.edges.length} edges${uiState.selectedIds.size > 1 ? ` · ${uiState.selectedIds.size} selected` : ''}`;
    selBar?.sync?.();
  };
  const onCreated = async (nextId) => { if (nextId) { uiState.selectedId = nextId; uiState.selectedIds = new Set([nextId]); } await refresh(); };
  const refresh = async () => {
    try {
      lastGraph = await ctx.invokeIpc('dag:getWorkspaceGraph', { filter: { zoomMode: uiState.zoomMode, searchQuery: uiState.search.trim() || undefined } });
      if (ctx?.state) { ctx.state.groups = lastGraph.groups || []; ctx.state.customPhases = Array.isArray(lastGraph.customPhases) ? lastGraph.customPhases : []; }
      tb.groupSel.replaceChildren(); addOpts(tb.groupSel, [['all', 'Group: all'], ...(lastGraph.groups || []).map((g) => [g.id, `Group: ${g.name}`])]);
      uiState.group = (lastGraph.groups || []).some((g) => g.id === uiState.group) ? uiState.group : 'all'; tb.groupSel.value = uiState.group;
      const hasTemp = (lastGraph.nodes || []).some((n) => n.data?.isTemporary); tb.purgeBtn.style.display = hasTemp ? '' : 'none'; tb.purgeBtn.disabled = !hasTemp;
      draw();
    } catch (err) { tb.statusLbl.textContent = err instanceof Error ? err.message : String(err); }
  };
  const tb = buildDagToolbar(ctx, uiState, {
    onModeChange: (m) => { viewport.classList.toggle('is-select-mode', m === 'select'); },
    onRefresh: refresh, onDraw: draw, onSortLayout,
    onCreateConversation: (isTemp) => openCreateConversationModal(ctx, lastGraph, onCreated, isTemp),
    onImport: () => openImportConversationsModal(ctx, () => refresh()),
    onOpenLinkModal: () => openLinkConversationsModal(ctx, lastGraph, onCreated),
    onOpenGroupModal: () => openGroupManagerModal(ctx, lastGraph, () => refresh()),
    onOpenAutomations: () => openAutomationsModal(ctx, uiState.selectedId, () => refresh()),
    onPurgeTemp: async () => { const res = await ctx.invokeIpc('conversation:purgeTempNodes', {}); ctx?.showToast?.(`Purged ${res?.purgedCount ?? 0} temporary node(s)`); if (res?.purgedNodeIds?.includes(uiState.selectedId)) { uiState.selectedId = null; uiState.selectedIds.clear(); } await refresh(); },
  });
  const shell = mk('div', 'dag-shell');
  world.append(groupLayer, svg, nodeLayer, edgeOverlay); panLayer.appendChild(world); viewport.append(panLayer, emptyEl, floatBar, minimap); shell.appendChild(viewport); root.append(tb.bar, shell); container.appendChild(root);
  selBar = buildDagSelectionBar({ ctx, uiState, getNodes: () => lastGraph.nodes || [], onRefresh: refresh, onClear: () => { uiState.selectedIds.clear(); uiState.selectedId = null; draw(); } });
  viewport.appendChild(selBar.el);
  attachCanvasInteractions({ viewport, world, svg, nodeLayer, ctx, uiState, view, getState: () => ({ nodes: visible.nodes, edges: visible.edges, groups: lastGraph.groups || [], posMap }), callbacks: { applyTransform, redrawLive, onDraw: draw, onRefresh: refresh, onOpenHarness, onUnlinkEdge } });
  viewport.addEventListener('wheel', (ev) => { ev.preventDefault(); const r = viewport.getBoundingClientRect(); zoomAt(view.scale * (ev.deltaY < 0 ? 1.1 : 0.9), ev.clientX - r.left, ev.clientY - r.top); }, { passive: false });
  await refresh();
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => { if (visible.nodes.length && lastGraph.groups?.length) redrawLive(); if (uiState.autoFit) fitToView(); });
}
