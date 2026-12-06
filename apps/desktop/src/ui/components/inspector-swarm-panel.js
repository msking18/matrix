/** @fileoverview Live Swarm Inspector section renderer and real-time `swarm.*` SSE subscriber. */
import { openDaemonEventStream } from './auth-client.js';
import { formatSwarmBudget, formatSwarmStatusBadge, mk, renderSwarmCard } from './inspector-swarm-card.js';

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

/** Renders active & recent Swarms, workers, budgets, IPC feeds, and conflict banners into `host`. */
export function renderInspectorSwarmSection(host, { node, ctx, onRefresh, onSwarmsLoaded } = {}) {
  if (!host) return;
  const seq = (Number(host.__swarmSeq) || 0) + 1;
  host.__swarmSeq = seq;

  const hdr = mk('div', 'inspector-dir-hdr', 'Swarms');
  if (!host.children?.length) {
    host.replaceChildren(hdr, mk('div', 'muted mono', 'Loading swarms...', null, { fontSize: '11px' }));
  }

  void (async () => {
    let swarms = [];
    try {
      const res = await ctx?.invokeIpc?.('swarm:list', node?.id ? { parentNodeId: node.id } : {});
      swarms = Array.isArray(res?.swarms) ? res.swarms : [];
    } catch {
      swarms = [];
    }
    if (seq !== host.__swarmSeq || host.isConnected === false) return;
    onSwarmsLoaded?.(swarms);

    if (!swarms.length) {
      host.replaceChildren(hdr, mk('div', 'muted mono swarm-empty', 'No active or recent swarms.'));
      return;
    }

    const details = await Promise.all(swarms.slice(0, 6).map(async (snap) => {
      try {
        const res = await ctx?.invokeIpc?.('swarm:get', { swarmId: snap.session.id, messageLimit: 40 });
        return { swarm: res?.swarm || snap, messages: Array.isArray(res?.messages) ? res.messages : [] };
      } catch {
        return { swarm: snap, messages: [] };
      }
    }));
    if (seq !== host.__swarmSeq || host.isConnected === false) return;

    const list = mk('div', 'swarm-list');
    const isTerminal = (st) => ['COMPLETED', 'FAILED', 'ABORTED'].includes(String(st || '').toUpperCase());
    const hasActive = details.some((d) => !isTerminal(d.swarm?.session?.status));
    details.forEach((item, idx) => {
      const st = item.swarm?.session?.status;
      const expanded = !isTerminal(st) || (!hasActive && idx === 0);
      list.append(renderSwarmCard({ swarm: item.swarm, messages: item.messages, ctx, onRefresh, expanded }));
    });
    host.replaceChildren(hdr, list);
  })();
}
