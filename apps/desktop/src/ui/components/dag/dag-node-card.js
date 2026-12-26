/** @fileoverview Matrix v3 DAG conversation node card renderer with 3px provider spine and drawn state icons. */
import { h } from '../core/dom.js';
import { icon } from '../core/icon.js';
import { providerToken } from '../core/provider.js';
import { getStateMeta } from '../core/state-registry.js';
import { NODE_H, NODE_W } from './dag-layout-engine.js';

/** Resolves the CSS token variable for a node's authoring provider. */
export const accentOf = (d) => {
  const p = providerToken({ provider: d?.provider, modelId: d?.modelId, upstreamProvider: d?.upstreamProvider });
  return p.cssVar ? `var(${p.cssVar})` : 'var(--mx-ink-3)';
};

function createPort(kind, nodeId, isSnap) {
  return h('span', {
    className: `dag-port ${kind === 'in' ? 'is-in' : 'is-out'}${isSnap ? ' is-snap' : ''}`,
    dataset: { port: kind, nodeId },
  });
}

/** Renders v3 DAG node cards into `layer` with 3px provider spines, state icons, and hover-only ports/actions. */
export function renderNodeCards(layer, nodes, posMap, uiState, handlers) {
  layer.replaceChildren();
  const isMacro = uiState.zoomMode !== 'MACRO';

  for (const node of nodes) {
    const pos = posMap.get(node.id);
    if (!pos) continue;
    const d = node.data || {};
    const prov = providerToken({ provider: d.provider, modelId: d.modelId, upstreamProvider: d.upstreamProvider });
    const st = getStateMeta(d.status);
    const isTemp = Boolean(d.isTemporary);
    const isReadOnly = Boolean(d.readOnly);
    const isDead = d.status === 'DEAD_END' || node.type === 'DeadEndNode' || d.status === 'PAUSED_GATE';
    const isHl = node.id === uiState.highlightedId || Boolean(d.isHighlighted || d.highlighted);
    const isSel = node.id === uiState.selectedId;
    const isMulti = Boolean(uiState.selectedIds && uiState.selectedIds.size > 1 && uiState.selectedIds.has(node.id));

    const spineVar = prov.cssVar ? `var(${prov.cssVar})` : 'var(--mx-ink-3)';
    const titleText = d.label || d.title || node.id;

    const actWrap = h('div', { className: 'dag-node-actions' },
      h('button', {
        className: 'mx-icon-btn', type: 'button', title: 'Open chat', 'aria-label': 'Open chat',
        onPointerdown: (ev) => ev.stopPropagation(),
        onClick: (ev) => { ev.stopPropagation(); handlers?.onOpenHarness?.(node); },
      }, icon('open-external', { size: 16 })),
    );
    if (node.type !== 'MemoryADRNode' && node.type !== 'CommitProvenanceNode') {
      const doneLbl = d.status === 'COMPLETED' ? 'Reopen conversation' : 'Mark completed';
      actWrap.append(
        h('button', {
          className: 'mx-icon-btn', type: 'button', title: doneLbl, 'aria-label': doneLbl,
          onPointerdown: (e) => e.stopPropagation(),
          onClick: (e) => { e.stopPropagation(); handlers?.onToggleComplete?.(node); },
        }, icon('done', { size: 16 })),
        h('button', {
          className: 'mx-icon-btn', type: 'button', title: 'Archive node', 'aria-label': 'Archive node',
          onPointerdown: (e) => e.stopPropagation(),
          onClick: (e) => { e.stopPropagation(); handlers?.onArchiveNode?.(node); },
        }, icon('archive-action', { size: 16 })),
        h('button', {
          className: 'mx-icon-btn', type: 'button', title: 'Delete node', 'aria-label': 'Delete node',
          onPointerdown: (e) => e.stopPropagation(),
          onClick: (e) => { e.stopPropagation(); handlers?.onDeleteNode?.(node); },
        }, icon('delete', { size: 16 })),
      );
    }

    const head = h('div', { className: 'dag-node-head' },
      h('span', { className: 'mx-status', dataset: { state: st.key, tone: st.tone } },
        icon(st.icon, { size: 16 }),
        isMacro ? h('span', null, st.label) : null,
      ),
      actWrap,
    );

    const sub = h('div', { className: 'dag-node-sub' }, `${d.role ? `${d.role} · ` : ''}${d.modelId || prov.label}`);
    const badges = isMacro ? h('div', { className: 'dag-node-badges' },
      h('span', { className: 'dag-node-phase' }, d.phase || 'DESIGN'),
      isTemp ? h('span', { className: 'dag-node-phase' }, 'Temp') : null,
      isReadOnly ? h('span', { className: 'dag-node-phase' }, icon('lock', { size: 16 }), 'Read-only') : null,
      d.groupName ? h('span', { className: 'dag-node-phase', title: d.groupName }, d.groupName) : null,
    ) : null;

    const foot = h('div', { className: 'dag-node-foot' },
      h('span', null, `$${Number(d.costUsd || 0).toFixed(4)}${isMacro ? ` · ${Number(d.tokens || 0).toLocaleString()} tok` : ''}`),
      h('span', { className: 'mx-small' }, icon(prov.glyph, { size: 16 })),
    );

    const quickAdd = h('button', {
      className: 'dag-quick-add',
      type: 'button',
      title: isReadOnly ? 'Fork writable branch' : 'Add linked child conversation',
      'aria-label': isReadOnly ? 'Fork writable branch' : 'Add linked child conversation',
      onPointerdown: (ev) => ev.stopPropagation(),
      onClick: (ev) => { ev.stopPropagation(); handlers?.onQuickAdd?.(node); },
    }, icon(isReadOnly ? 'fork' : 'add', { size: 16 }));

    const card = h('div', {
      className: `dag-node${isMulti ? ' is-multi' : ''}`,
      dataset: {
        nodeId: node.id,
        selected: String(isSel),
        highlighted: String(isHl),
        dead: String(isDead),
        temp: String(isTemp),
      },
      vars: { 'mx-x': `${pos.x}px`, 'mx-y': `${pos.y}px`, 'mx-w': `${NODE_W}px`, 'mx-h': `${NODE_H}px`, 'mx-spine': spineVar },
      onDblclick: (ev) => { ev.stopPropagation(); handlers?.onOpenHarness?.(node); },
    },
      createPort('in', node.id, uiState.snapTargetId === node.id),
      head,
      h('div', { className: 'dag-node-title', title: titleText }, titleText),
      sub,
      badges,
      foot,
      createPort('out', node.id, false),
      quickAdd,
    );
    layer.append(card);
  }
}
