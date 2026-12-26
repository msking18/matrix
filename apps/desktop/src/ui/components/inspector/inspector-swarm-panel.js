/** @fileoverview Live Swarm Inspector section renderer and real-time `swarm.*` SSE subscriber. */
import { openDaemonEventStream } from '../core/auth-client.js';
import { formatSwarmBudget, formatSwarmStatusBadge, mk } from './inspector-swarm-card.js';
import { openSwarmMissionControlOverlay } from '../swarm/swarm-mission-control.js';

export { formatSwarmBudget, formatSwarmStatusBadge };

/** Updates a `swarmId -> { status, alert }` map from a `swarm.*` SSE event and returns active badge info. */
export function applySwarmEventToMap(liveSwarms, evt) {
  const data = evt?.detail ?? evt;
  if (!data || typeof data !== 'object') return false;
  const topic = String(data.topic || '');
  const p = data.payload && typeof data.payload === 'object' ? data.payload : data;
  const sid = p?.swarmId;
  if (sid) {
    if (topic === 'swarm.conflict') liveSwarms.set(sid, { status: 'CONFLICT', alert: true });
    else if (topic === 'swarm.escalated') liveSwarms.set(sid, { status: liveSwarms.get(sid)?.status || 'RUNNING', alert: true });
    else if (topic === 'swarm.completed') liveSwarms.set(sid, { status: 'COMPLETED', alert: false });
    else if (!p.workerId && p.status) {
      const st = String(p.status).toUpperCase();
      liveSwarms.set(sid, { status: st, alert: st === 'CONFLICT' });
    } else if (!liveSwarms.has(sid)) {
      liveSwarms.set(sid, { status: 'RUNNING', alert: false });
    }
  }
  return true;
}

/** Computes active count and alert class for the Inspector `Swarm` badge. */
export function getSwarmBadgeState(liveSwarms) {
  const active = [...liveSwarms.values()].filter((s) => !['COMPLETED', 'FAILED', 'ABORTED'].includes(s.status));
  return { total: active.length, cls: active.some((s) => s.alert) ? 'badge badge-danger' : 'badge badge-gold' };
}

/** Computes total active count and alert class for the Inspector `Agents` badge. */
export function getAgentsBadgeState(liveSubAgents, liveSwarms) {
  const active = [...liveSwarms.values()].filter((s) => !['COMPLETED', 'FAILED', 'ABORTED'].includes(s.status));
  const total = (Array.isArray(liveSubAgents) ? liveSubAgents.length : 0) + active.length;
  return { total, cls: active.some((s) => s.alert) ? 'badge badge-danger' : 'badge badge-gold' };
}

/** Subscribes to live `swarm.*` daemon SSE or window events scoped to `workspaceId`. */
export function subscribeSwarmEvents({ workspaceId, hasSharedStream = false, onEvent } = {}) {
  const handle = (evt) => {
    const data = evt?.detail ?? evt;
    if (!data || typeof data !== 'object') return;
    if (data.topic && !String(data.topic).startsWith('swarm.')) return;
    if (data.workspaceId && workspaceId && data.workspaceId !== workspaceId) return;
    onEvent?.(data);
  };
  const closeSse = hasSharedStream ? null : openDaemonEventStream(handle, ['swarm.*']);
  const onWin = (ev) => handle(ev?.detail);
  const hasWin = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
  if (hasWin) {
    window.addEventListener('matrix:swarm-event', onWin);
    window.addEventListener('matrix:daemon-event', onWin);
  }
  return () => {
    try { closeSse?.(); } catch { /* ignore */ }
    if (hasWin && typeof window.removeEventListener === 'function') {
      window.removeEventListener('matrix:swarm-event', onWin);
      window.removeEventListener('matrix:daemon-event', onWin);
    }
  };
}

/** Renders compact Swarm summaries in the right Inspector with an `Open Mission Control` overlay button. */
export function renderInspectorSwarmSection(host, { node, ctx, onRefresh, onSwarmsLoaded } = {}) {
  if (!host) return;
  const seq = (Number(host.__swarmSeq) || 0) + 1;
  host.__swarmSeq = seq;

  const hdr = mk('div', 'swarm-row-top');
  hdr.append(mk('div', 'inspector-dir-hdr', 'Swarms'));
  const openAllBtn = mk('button', 'btn btn-xs btn-ghost', 'Open Mission Control', { type: 'button', 'data-action': 'open-mission-control' });
  openAllBtn.addEventListener('click', () => openSwarmMissionControlOverlay({ ctx, parentNodeId: node?.id }));
  hdr.append(openAllBtn);
  if (!host.children?.length) {
    host.replaceChildren(hdr, mk('div', 'muted mono', 'Loading swarms...', null, { fontSize: '11px' }));
  }

  void (async () => {
    let swarms = [];
    try {
      const res = await ctx?.invokeIpc?.('swarm:list', node?.id ? { parentNodeId: node.id } : {});
      swarms = Array.isArray(res?.swarms) ? res.swarms : [];
    } catch { swarms = []; }
    if (seq !== host.__swarmSeq || host.isConnected === false) return;
    onSwarmsLoaded?.(swarms);

    if (!swarms.length) {
      host.replaceChildren(hdr, mk('div', 'muted swarm-empty', 'No active or recent swarms in this conversation.'));
      return;
    }

    const list = mk('div', 'swarm-list');
    for (const snap of swarms.slice(0, 8)) {
      const s = snap.session || {};
      const workers = Array.isArray(snap.workers) ? snap.workers : [];
      const st = formatSwarmStatusBadge(s.status);
      const b = formatSwarmBudget(s);
      const item = mk('div', 'swarm-compact-item', null, { 'data-swarm-id': s.id });

      const top = mk('div', 'swarm-row-top');
      top.append(mk('strong', 'swarm-title', s.title || s.id), mk('span', st.cls, st.label, { 'data-swarm-status': st.label }));

      const dots = mk('div', 'swarm-compact-dots');
      const runN = workers.filter((w) => ['RUNNING', 'QUEUED'].includes(String(w.status).toUpperCase())).length;
      const waitN = workers.filter((w) => String(w.status).toUpperCase() === 'WAITING').length;
      const doneN = workers.filter((w) => String(w.status).toUpperCase() === 'COMPLETED').length;
      const errN = workers.filter((w) => ['FAILED', 'ABORTED'].includes(String(w.status).toUpperCase())).length;
      for (const w of workers.slice(0, 8)) dots.append(mk('span', `swarm-dot is-${String(w.status || 'running').toLowerCase()}`, null, { title: `@${w.name}: ${w.status}` }));
      const counts = [runN && `${runN} active`, waitN && `${waitN} waiting`, doneN && `${doneN} done`, errN && `${errN} failed`].filter(Boolean).join(' · ') || `${workers.length} workers`;
      dots.append(mk('span', null, counts));

      const bar = mk('div', 'swarm-budget-bar');
      bar.append(mk('div', `swarm-budget-fill${b.pct >= 90 ? ' is-danger' : ''}`, null, null, { width: `${b.pct}%` }));

      const foot = mk('div', 'swarm-compact-footer');
      foot.append(mk('span', 'swarm-roster-meta mono', `${b.usdText} · ${b.tokText}`));
      const openBtn = mk('button', 'btn btn-xs btn-primary', st.label === 'CONFLICT' ? 'Resolve conflict' : 'Inspect', { type: 'button', 'data-action': 'inspect-swarm', 'data-swarm-id': s.id });
      openBtn.addEventListener('click', () => openSwarmMissionControlOverlay({ ctx, swarmId: s.id, parentNodeId: node?.id }));
      foot.append(openBtn);
      if (st.label === 'RUNNING' || st.label === 'CONFLICT') {
        const cBtn = mk('button', 'btn btn-xs btn-danger', 'Cancel', { type: 'button', 'data-action': 'cancel-swarm' });
        cBtn.addEventListener('click', () => void ctx?.invokeIpc?.('swarm:cancel', { swarmId: s.id }).then(() => onRefresh?.()));
        foot.append(cBtn);
      }

      item.append(top, dots, bar, foot);
      list.append(item);
    }
    host.replaceChildren(hdr, list);
  })();
}
