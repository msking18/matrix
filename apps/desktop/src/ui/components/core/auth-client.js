/**
 * @fileoverview Renderer authentication client for Bearer sessionToken + HttpOnly cookie IPC
 * and `/api/events` daemon-wide SSE subscriptions. Never logs or places tokens in URLs.
 */

const KNOWN_DAEMON_TOPICS = [
  'workspace.opened', 'workspace.evicted', 'turn.started', 'turn.completed', 'turn.failed',
  'approval.required', 'approval.resolved', 'file_lease.conflict', 'file_lease.shell_collision',
  'task.updated',
  'swarm.updated', 'swarm.message', 'swarm.escalated', 'swarm.conflict', 'swarm.completed',
  'notification.created', 'notification.updated',
  'mcp.untrusted_workspace', 'mcp.status', 'finops.quota_alert', 'subagent.failed',
  'automation.run.started', 'automation.run.completed', 'automation.run.failed',
];

let cachedToken = null;

/** Initializes and caches the renderer session token from Electron preload or browser fallback. */
export async function initAuthClient() {
  if (typeof window === 'undefined') { cachedToken = ''; return ''; }
  let token = '';
  try {
    if (typeof window.matrixDesktop?.getSessionToken === 'function') {
      const t = await window.matrixDesktop.getSessionToken();
      if (typeof t === 'string' && t.trim()) token = t.trim();
    }
  } catch {
    // Fallback to HttpOnly cookie or injected browser token when preload is unavailable.
  }
  if (!token && typeof window.__MATRIX_SESSION_TOKEN__ === 'string') {
    token = window.__MATRIX_SESSION_TOKEN__.trim();
  }
  cachedToken = token;
  return cachedToken;
}

/** Returns headers including `Authorization: Bearer <token>` when a session token is present. */
export function getAuthHeaders(extra = {}) {
  const headers = { ...extra };
  if (cachedToken) headers.Authorization = `Bearer ${cachedToken}`;
  return headers;
}

/** Performs an authenticated same-origin fetch attaching Bearer token when available. */
export async function authedFetch(url, init = {}) {
  if (cachedToken === null) await initAuthClient();
  return fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: getAuthHeaders(init.headers || {}),
  });
}

/** Invokes a typed control-plane IPC channel with Bearer/cookie auth and optional `workspaceId`. */
export async function authedInvokeIpc(channel, payload, workspaceId, opts) {
  const wsId = typeof workspaceId === 'string' ? workspaceId.trim() : '';
  const hasExplicitWs = payload && typeof payload === 'object' && typeof payload.workspaceId === 'string' && payload.workspaceId.trim().length > 0;
  const nextPayload = wsId && !hasExplicitWs
    ? { ...(payload && typeof payload === 'object' ? payload : {}), workspaceId: wsId }
    : payload;
  const res = await authedFetch('/api/ipc', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel, payload: nextPayload }),
    ...(opts?.signal ? { signal: opts.signal } : {}),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || body.ok !== true) throw new Error(body?.error || `IPC call failed (${res.status})`);
  return body.result;
}

function expandSseTopics(topics) {
  if (!Array.isArray(topics) || topics.length === 0 || topics.includes('*')) return KNOWN_DAEMON_TOPICS;
  const out = new Set();
  for (const raw of topics) {
    const pat = String(raw || '').trim();
    if (!pat) continue;
    if (pat.endsWith('.*')) {
      const prefix = pat.slice(0, -1);
      for (const t of KNOWN_DAEMON_TOPICS) if (t.startsWith(prefix)) out.add(t);
    } else {
      out.add(pat);
    }
  }
  return [...out];
}

/** Opens an authenticated SSE stream to `/api/events` and returns a clean unsubscribe function. */
export function openDaemonEventStream(onEvent, topics = []) {
  if (typeof EventSource === 'undefined' || typeof onEvent !== 'function') return () => {};
  const list = Array.isArray(topics) ? topics.map((t) => String(t).trim()).filter(Boolean) : [];
  const url = list.length > 0 ? `/api/events?topics=${encodeURIComponent(list.join(','))}` : '/api/events';
  const es = new EventSource(url);
  const handle = (msg) => {
    try {
      const parsed = JSON.parse(msg.data);
      if (parsed && typeof parsed === 'object') onEvent(parsed);
    } catch { /* ignore malformed event payloads */ }
  };
  es.onmessage = handle;
  for (const topic of expandSseTopics(list)) es.addEventListener(topic, handle);
  return () => { try { es.close(); } catch { /* ignore */ } };
}
