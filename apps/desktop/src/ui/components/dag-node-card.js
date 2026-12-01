/**
 * @fileoverview Interactive DAG conversation node card renderer with input/output ports,
 * inline quick-spawn `(+)` trigger, multi-select badges, and full-viewport harness entry (`ADR D14`).
 */
import { mk } from './dag-workbench-drawer.js';
import { NODE_H, NODE_W } from './dag-layout-engine.js';

const ACCENT = {
  gemini: '#38BDF8', anthropic: '#FB923C', openai: '#34D399', openrouter: '#C084FC',
  groq: '#F97316', deepseek: '#3B82F6', xai: '#E2E8F0', mistral: '#F59E0B', together: '#2DD4BF', cerebras: '#F472B6',
  ollama: '#FACC15', 'lm-studio': '#FACC15', 'llama-cpp': '#FACC15', vllm: '#FACC15',
  amber: '#F59E0B', gold: '#F59E0B', crimson: '#FB7185', emerald: '#34D399',
  violet: '#C084FC', cyan: '#38BDF8', indigo: '#F59E0B', slate: '#787067',
};
const ELLIP = { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' };
const SOURCE_BADGE = {
  antigravity: ['badge badge-gemini', 'ANTIGRAVITY'],
  'claude-code': ['badge badge-anthropic', 'CLAUDE CODE'],
  codex: ['badge badge-openai', 'CODEX'],
};

/** Resolves the accent color hex for a node's data payload. */
export const accentOf = (d) => d?.accentHex || ACCENT[d?.themeColor] || ACCENT[d?.provider] || '#F59E0B';

function createPort(kind, nodeId, isSnap) {
  const el = mk('span', `dag-port ${kind === 'in' ? 'is-in' : 'is-out'}${isSnap ? ' is-snap' : ''}`);
  el.dataset.port = kind;
  el.dataset.nodeId = nodeId;
  return el;
}

/**
 * Renders Warm Obsidian Glass node cards into `layer` with interactive ports, `(+)` quick-add,
 * and `Open ⤢` harness triggers.
 * @param {HTMLElement} layer Target `.dag-world` node container.
 * @param {Array<Record<string, any>>} nodes Visible nodes to render.
 * @param {Map<string, { x: number; y: number }>} posMap World coordinate map keyed by node ID.
 * @param {Record<string, any>} uiState Active canvas UI selection/snap state.
 * @param {{ onQuickAdd?: (n: any) => void; onOpenHarness?: (n: any) => void }} handlers Card callbacks.
 */
export function renderNodeCards(layer, nodes, posMap, uiState, handlers) {
  layer.replaceChildren();
  for (const node of nodes) {
    const pos = posMap.get(node.id);
    if (!pos) continue;
    const d = node.data || {};
    const accent = accentOf(d);
    const isTemp = Boolean(d.isTemporary);
    const isReadOnly = Boolean(d.readOnly);
    const srcBadge = d.source && d.source !== 'matrix' ? (SOURCE_BADGE[d.source] || ['badge', String(d.source).toUpperCase()]) : null;
    const isDead = d.status === 'DEAD_END' || node.type === 'DeadEndNode' || d.status === 'PAUSED_GATE';
    const isHl = node.id === uiState.highlightedId || Boolean(d.isHighlighted || d.highlighted);
    const isSel = node.id === uiState.selectedId;
    const isMulti = Boolean(uiState.selectedIds && uiState.selectedIds.size > 1 && uiState.selectedIds.has(node.id));
    const barCol = isDead ? '#FB7185' : isTemp ? '#F59E0B' : accent;
    const bdrCol = isDead ? '#FB7185' : isSel ? '#F59E0B' : isTemp ? '#F59E0B' : isHl ? '#34D399' : 'rgba(255, 248, 235, 0.14)';

    const card = mk('div', `dag-node card${isSel ? ' is-selected' : ''}${isMulti ? ' is-multi' : ''}${isHl ? ' is-highlighted' : ''}`, null, {
      position: 'absolute', left: `${pos.x}px`, top: `${pos.y}px`, width: `${NODE_W}px`, minHeight: `${NODE_H}px`,
      display: 'flex', flexDirection: 'column', gap: '3px', padding: '10px 12px', boxSizing: 'border-box',
      background: 'rgba(24, 21, 18, 0.88)', border: `1px ${isTemp ? 'dashed' : 'solid'} ${bdrCol}`, borderLeft: `3px solid ${barCol}`,
      boxShadow: isSel ? '0 0 0 1.5px #F59E0B, 0 0 22px rgba(245, 158, 11, 0.25)'
        : isHl ? '0 0 0 1.5px #34D399, 0 0 18px rgba(52, 211, 153, 0.28)' : 'var(--shadow-glass)',
    }, {
      ondblclick: (ev) => { ev.stopPropagation(); handlers?.onOpenHarness?.(node); },
    });
    card.dataset.nodeId = node.id;

    const top = mk('div', 'card-header', null, { marginBottom: '2px', gap: '6px', flexWrap: 'nowrap', justifyContent: 'space-between', alignItems: 'center' });
    const provPill = mk('span', 'mono', d.provider || node.type.replace('Node', ''), {
      fontSize: '10px', textTransform: 'uppercase', color: accent, fontWeight: 600, flexShrink: '0', letterSpacing: '0.04em',
    });
    const actWrap = mk('div', 'dag-node-actions', null, { display: 'inline-flex', alignItems: 'center', gap: '4px', flexShrink: '0' });
    const openBtn = mk('button', 'btn btn-sm', 'Open ⤢', {
      padding: '1px 6px', fontSize: '9.5px', flexShrink: '0',
      borderColor: 'rgba(245, 158, 11, 0.36)', color: '#FFC174', background: 'rgba(245, 158, 11, 0.1)',
    }, {
      type: 'button', title: 'Open Full-Viewport Node Harness',
      onpointerdown: (ev) => ev.stopPropagation(),
      onclick: (ev) => { ev.stopPropagation(); handlers?.onOpenHarness?.(node); },
    });
    actWrap.append(openBtn);
    if (node.type !== 'MemoryADRNode' && node.type !== 'CommitProvenanceNode') {
      const archBtn = mk('button', 'dag-icon-btn', '▤', null, { type: 'button', title: 'Archive conversation node', onpointerdown: (e) => e.stopPropagation(), onclick: (e) => { e.stopPropagation(); handlers?.onArchiveNode?.(node); } });
      const delBtn = mk('button', 'dag-icon-btn is-danger', '×', null, { type: 'button', title: 'Delete conversation node', onpointerdown: (e) => e.stopPropagation(), onclick: (e) => { e.stopPropagation(); handlers?.onDeleteNode?.(node); } });
      actWrap.append(archBtn, delBtn);
    }
    top.append(provPill, actWrap);

    const titleText = d.label || d.title || node.id;
    const titleEl = mk('div', null, titleText, { ...ELLIP, display: 'block', fontSize: '12.5px', fontWeight: 600, color: '#F7F4EF' }, { title: titleText });
    const subEl = mk('div', 'mono muted', `${d.role ? `${d.role} · ` : ''}${d.modelId || d.subtitle || ''}`, { ...ELLIP, display: 'block', fontSize: '10.5px' });
    const badgeRow = mk('div', null, null, { display: 'flex', gap: '5px', alignItems: 'center', flexWrap: 'wrap', marginTop: '4px' });
    badgeRow.append(
      mk('span', 'badge', d.phase || 'DESIGN', { fontSize: '9px', padding: '1px 5px', flexShrink: '0' }),
      mk('span', isDead ? 'badge badge-danger' : 'badge', d.status || 'IDLE', { fontSize: '9px', padding: '1px 5px', flexShrink: '0' }),
    );
    if (isTemp) badgeRow.append(mk('span', 'badge badge-gold', 'TEMP', { fontSize: '9px', padding: '1px 5px', flexShrink: '0' }));
    if (srcBadge) badgeRow.append(mk('span', srcBadge[0], srcBadge[1], { fontSize: '9px', padding: '1px 5px', flexShrink: '0' }));
    if (isReadOnly) badgeRow.append(mk('span', 'badge badge-gold', '🔒 READ-ONLY', { fontSize: '9px', padding: '1px 5px', flexShrink: '0' }));

    const foot = mk('div', null, null, {
      display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px',
      marginTop: 'auto', paddingTop: '5px', borderTop: '1px solid rgba(247, 244, 239, 0.06)',
    });
    foot.append(mk('span', 'mono secondary', `$${Number(d.costUsd || 0).toFixed(4)} · ${Number(d.tokens || 0).toLocaleString()} tok`, { fontSize: '10.5px', flexShrink: '0' }));
    if (d.groupName) {
      foot.appendChild(mk('span', 'badge', d.groupName, {
        display: 'block', maxWidth: '128px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        fontSize: '9px', padding: '1px 5px',
      }, { title: d.groupName }));
    }

    const quickAdd = mk('button', 'dag-quick-add', isReadOnly ? '⑂' : '+', null, {
      type: 'button', title: isReadOnly ? 'Fork writable branch from read-only node' : 'Add linked child conversation & open',
      onpointerdown: (ev) => ev.stopPropagation(),
      onclick: (ev) => { ev.stopPropagation(); handlers?.onQuickAdd?.(node); },
    });

    card.append(
      createPort('in', node.id, uiState.snapTargetId === node.id),
      top, titleEl, subEl, badgeRow, foot,
      createPort('out', node.id, false),
      quickAdd,
    );
    layer.appendChild(card);
  }
}
